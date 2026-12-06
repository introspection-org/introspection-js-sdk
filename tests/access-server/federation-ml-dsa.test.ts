/**
 * Four-party AAuth with ML-DSA-65 (FIPS 204, JOSE per RFC 9964) wherever a
 * key is configured: the Person Server, the Access Server and the resource
 * sign their tokens with ML-DSA-65 keys, the Person Server signs its requests
 * to the Access Server and its R3 reads with one (`sig=jwks_uri`), and the
 * agent's session key, which every token binds, is ML-DSA-65 too. Its own
 * file, so no key cache holds the Ed25519 keys federation.test.ts serves
 * under the same identifiers. Request signatures need an @hellocoop/httpsig
 * that implements ML-DSA, so it runs only with one.
 *
 * Mock exception 1 of AGENTS.md §6: no LLM call; every party is real code.
 */
import { clearMetadataCache, parseRequirementHeader } from "@aauth/resource";
import {
  type AccessServer,
  createAccessServer,
} from "@introspection-sdk/aauth-access-server";
import {
  type Approval,
  type PersonServer,
  createPersonServer,
} from "@introspection-sdk/aauth-person-server";
import { loadSigner, type Signer } from "@introspection-sdk/aauth-protocol";
import {
  type AAuthResource,
  createAAuthResource,
} from "@introspection-sdk/aauth-resource";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { httpSignatures, pem } from "../aauth-protocol/ml-dsa-support.js";

const PS = "https://ps.acme.example";
const AS = "https://as.flightsector.example";
const RESOURCE = "https://booking.flightsector.example";
const PROVIDER = "https://agents.example";
const USD = { unit: "USD", decimals: 2 };

let provider: Signer;
let ps: PersonServer;
let as: AccessServer;
let resource: AAuthResource;
const asked: Approval[] = [];

/** The booking resource's one paid call. */
async function reserve(request: Request): Promise<Response> {
  const body = await request.text();
  const { amount } = JSON.parse(body) as { amount: number };
  const authz = await resource.authorize(request, body, {
    scope: "booking.reserve",
    operation: { action: "reserve" },
    parameters: { offer: `QT-${amount}` },
    summary: `QT Sydney for $${amount / 100}`,
    budget: { amount, ...USD },
  });
  return authz.ok ? Response.json({ booked: true }) : authz.response;
}

/** Every party, by origin. */
async function world(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const request = input instanceof Request ? input : new Request(input, init);
  const { origin, pathname } = new URL(request.url);
  if (origin === PROVIDER && pathname === "/.well-known/aauth-agent.json")
    return Response.json({ issuer: PROVIDER, jwks_uri: `${PROVIDER}/jwks` });
  if (origin === PROVIDER && pathname === "/jwks")
    return Response.json(provider.jwks);
  if (origin === PS) return ps.handle(request);
  if (origin === AS) return as.handle(request);
  if (origin === RESOURCE && pathname === "/reserve") return reserve(request);
  if (origin === RESOURCE)
    return (
      (await resource.handle(request)) ?? new Response(null, { status: 404 })
    );
  return new Response("not found", { status: 404 });
}

/** An agent whose session key is ML-DSA-65, signing each request with it. */
async function mlDsaAgent() {
  const session = await loadSigner({ signingAlgorithm: "ML-DSA-65" });
  const iat = Math.floor(Date.now() / 1000);
  const token = await provider.sign(
    {
      iss: PROVIDER,
      dwk: "aauth-agent.json",
      sub: "aauth:travel@agents.example",
      ps: PS,
      jti: crypto.randomUUID(),
      iat,
      exp: iat + 600,
      cnf: { jwk: session.jwks.keys[0] },
    },
    "aa-agent+jwt",
  );
  return {
    jwk: session.jwks.keys[0]!,
    async send(
      method: string,
      url: string,
      body?: Record<string, unknown>,
      jwt = token,
    ) {
      const text = body ? JSON.stringify(body) : undefined;
      const headers = await session.signRequest(
        {
          url,
          method,
          ...(text
            ? { body: text, headers: { "Content-Type": "application/json" } }
            : {}),
        },
        { type: "jwt", jwt },
      );
      return world(
        new Request(url, { method, headers, ...(text ? { body: text } : {}) }),
      );
    },
  };
}

describe.runIf(httpSignatures)("four-party AAuth with ML-DSA-65 keys", () => {
  beforeAll(async () => {
    clearMetadataCache();
    vi.stubGlobal("fetch", world);
    provider = await loadSigner({ kid: "provider" });
    ps = await createPersonServer({
      issuer: PS,
      basePath: "/ps",
      trustedAgentProviders: [PROVIDER],
      signingKey: pem("ml-dsa-65"),
      defaultTenant: "acme",
      directory: {
        person: () => ({ id: "sam", name: "Sam", tenant: "acme" }),
        approver: () => ({ id: "dana", name: "Dana", tenant: "acme" }),
      },
      onApproval: (approval) => {
        asked.push(approval);
      },
      fetch: world,
    });
    as = await createAccessServer({
      issuer: AS,
      resources: [RESOURCE],
      personServers: [PS],
      agentProviders: [PROVIDER],
      signingAlgorithm: "ML-DSA-65",
      policy: () => ({ decision: "allow" }),
      fetch: world,
    });
    resource = await createAAuthResource({
      issuer: RESOURCE,
      name: "Booking",
      scopes: { "booking.reserve": "Reserve" },
      personServers: [PS],
      agentProviders: [PROVIDER],
      accessServer: AS,
      signingAlgorithm: "ML-DSA-65",
      fetch: world,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.stubGlobal("fetch", world);
  });

  it("approves a mission, federates at the Access Server, and books with its auth token", async () => {
    const agent = await mlDsaAgent();
    const proposed = await agent.send("POST", `${PS}/ps/mission`, {
      description: "Sydney",
      resources: [RESOURCE],
      login_hint: "sam@acme.example",
    });
    expect(proposed.status).toBe(202);
    await ps.decide("acme", asked.at(-1)!.id, {
      status: "approved",
      budget: { amount: 300_000, ...USD },
    });
    const trip = (await (
      await agent.send("GET", proposed.headers.get("location")!)
    ).json()) as { person_tokens: Record<string, string> };
    const personToken = trip.person_tokens[RESOURCE]!;
    expect(decodeProtectedHeader(personToken).alg).toBe("ML-DSA-65");

    const challenged = await agent.send(
      "POST",
      `${RESOURCE}/reserve`,
      { amount: 165_000 },
      personToken,
    );
    expect(challenged.status).toBe(401);
    const { resourceToken } = parseRequirementHeader(
      challenged.headers.get("aauth-requirement")!,
    );
    expect(decodeProtectedHeader(resourceToken!)).toMatchObject({
      alg: "ML-DSA-65",
      typ: "aa-resource+jwt",
    });

    const issued = await agent.send("POST", `${PS}/ps/token`, {
      resource_token: resourceToken,
      presented_token: personToken,
    });
    expect(issued.status).toBe(200);
    const { auth_token } = (await issued.json()) as { auth_token: string };
    expect(decodeProtectedHeader(auth_token).alg).toBe("ML-DSA-65");
    expect(decodeJwt(auth_token)).toMatchObject({
      iss: AS,
      ps: PS,
      cnf: { jwk: agent.jwk },
    });

    const booked = await agent.send(
      "POST",
      `${RESOURCE}/reserve`,
      { amount: 165_000 },
      auth_token,
    );
    expect(booked.status).toBe(200);
    expect(await booked.json()).toEqual({ booked: true });
  });
});
