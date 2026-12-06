/**
 * @introspection-sdk/aauth-person-server end to end, in process: an agent signing
 * with @hellocoop/httpsig, an agent provider and a resource behind an
 * injected fetch, and an operator deciding approvals.
 */
import {
  createHash,
  generateKeyPairSync,
  randomUUID as randomId,
} from "node:crypto";

import { clearMetadataCache, verifyToken } from "@aauth/resource";
import { fetch as signedFetch } from "@hellocoop/httpsig";
import {
  createPersonServer,
  DEFAULT_TENANT,
  MemoryStore,
  type Approval,
  type ApprovalState,
  type ApprovalStatus,
  type Mission,
  type Person,
  type PersonServer,
  type PersonServerOptions,
  type Store,
} from "@introspection-sdk/aauth-person-server";
import { loadSigner, type Signer } from "@introspection-sdk/aauth-protocol";
import {
  type JWK,
  type JWTPayload,
  SignJWT,
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  importPKCS8,
  jwtVerify,
} from "jose";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  acceptedHttp,
  httpSignatures,
  pem,
  supported,
} from "../aauth-protocol/ml-dsa-support.js";

const PS = "https://ps.acme.example";
const PROVIDER = "https://agents.example";
const RESOURCE = "https://booking.example";
const R3 = `${RESOURCE}/r3/1`;
const USD = { unit: "USD", decimals: 2 };

const people: Person[] = [
  {
    id: "sam",
    name: "Sam",
    email: "sam@acme.example",
    tenant: "acme",
    manager: "dana",
  },
  { id: "dana", name: "Dana", email: "dana@acme.example", tenant: "acme" },
];

interface Party {
  key: CryptoKey;
  jwk: JWK;
  publicJwk: JWK;
  sign(claims: JWTPayload, typ: string): Promise<string>;
}

async function party(kid: string): Promise<Party> {
  const { privateKey, publicKey } = await generateKeyPair("Ed25519", {
    extractable: true,
  });
  const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: "Ed25519" };
  const jwk = { ...(await exportJWK(privateKey)), kid, alg: "Ed25519" };
  return {
    key: privateKey,
    jwk,
    publicJwk,
    sign: (claims, typ) => {
      const iat = Math.floor(Date.now() / 1000);
      return new SignJWT({
        iat,
        exp: iat + 600,
        jti: crypto.randomUUID(),
        ...claims,
      })
        .setProtectedHeader({ alg: "Ed25519", typ, kid })
        .sign(privateKey);
    },
  };
}

let provider: Party;
let resource: Party;
let proposal: string;

/** What the Person Server fetches: the provider's and the resource's keys, and the R3 proposal. */
async function world(input: string): Promise<Response> {
  const documents: Record<string, unknown> = {
    [`${PROVIDER}/.well-known/aauth-agent.json`]: {
      issuer: PROVIDER,
      jwks_uri: `${PROVIDER}/jwks`,
    },
    [`${PROVIDER}/jwks`]: { keys: [provider.publicJwk] },
    [`${RESOURCE}/.well-known/aauth-resource.json`]: {
      issuer: RESOURCE,
      jwks_uri: `${RESOURCE}/jwks`,
    },
    [`${RESOURCE}/jwks`]: { keys: [resource.publicJwk] },
  };
  if (input === R3) return new Response(proposal);
  const body = documents[input];
  return body
    ? Response.json(body)
    : new Response("not found", { status: 404 });
}

class AgentClient {
  token = "";
  session!: Party;
  /** An ML-DSA-65 session key, signing in place of `session`'s Ed25519 one. */
  mlDsa?: Signer;

  static async create(
    sub = "aauth:travel@agents.example",
    claims: JWTPayload = {},
  ) {
    const agent = new AgentClient();
    agent.session = await party("session");
    return agent.bind(sub, claims);
  }

  /** An agent whose session key is ML-DSA-65. */
  static async createMlDsa() {
    const agent = new AgentClient();
    agent.mlDsa = await loadSigner({ signingAlgorithm: "ML-DSA-65" });
    agent.session = { publicJwk: agent.mlDsa.jwks.keys[0]! } as Party;
    return agent.bind("aauth:travel@agents.example", {});
  }

  /** Its agent token, from the provider, binding its session key. */
  private async bind(sub: string, claims: JWTPayload) {
    this.token = await provider.sign(
      {
        iss: PROVIDER,
        dwk: "aauth-agent.json",
        sub,
        ps: PS,
        cnf: { jwk: this.session.publicJwk },
        ...claims,
      },
      "aa-agent+jwt",
    );
    return this;
  }

  async request(method: string, url: string, body?: Record<string, unknown>) {
    const text = body ? JSON.stringify(body) : undefined;
    if (this.mlDsa)
      return new Request(url, {
        method,
        headers: await this.mlDsa.signRequest(
          {
            url,
            method,
            ...(text
              ? { body: text, headers: { "Content-Type": "application/json" } }
              : {}),
          },
          { type: "jwt", jwt: this.token },
        ),
        ...(text ? { body: text } : {}),
      });
    const { headers } = await signedFetch(url, {
      method,
      ...(text
        ? { body: text, headers: { "Content-Type": "application/json" } }
        : {}),
      signingKey: this.session.jwk as JsonWebKey,
      signatureKey: { type: "jwt", jwt: this.token },
      dryRun: true,
    });
    return new Request(url, {
      method,
      headers,
      ...(text ? { body: text } : {}),
    });
  }
}

async function resourceToken(
  agent: AgentClient,
  presented: string,
  amount?: number,
  claims: JWTPayload = {},
) {
  const person = decodeJwt(presented);
  return resource.sign(
    {
      iss: RESOURCE,
      dwk: "aauth-resource.json",
      aud: PS,
      ps: PS,
      sub: person.sub,
      presented_jti: person.jti,
      agent_jkt: await thumbprint(agent.session.publicJwk),
      mission_s256: person.mission_s256,
      tenant: person.tenant,
      scope: "booking.reserve",
      r3_uri: R3,
      r3_s256: createHash("sha256").update(proposal).digest("base64url"),
      ...(amount !== undefined ? { budget: { amount, ...USD } } : {}),
      ...claims,
    },
    "aa-resource+jwt",
  );
}

async function thumbprint(jwk: JWK) {
  const { calculateJwkThumbprint } = await import("jose");
  return calculateJwkThumbprint(jwk);
}

let ps: PersonServer;
let asked: Approval[];

beforeEach(async () => {
  clearMetadataCache();
  provider = await party("provider");
  resource = await party("resource");
  proposal = JSON.stringify({
    display: { summary: "QT Sydney, 4 nights, $1,680" },
  });
  asked = [];
  ps = await server();
});

/** The Person Server under test, over `store` when given; its people are all acme's, its default tenant. */
const server = (store?: Store, overrides: Partial<PersonServerOptions> = {}) =>
  createPersonServer({
    issuer: PS,
    basePath: "/ps",
    trustedAgentProviders: [PROVIDER],
    directory: {
      person: (hint) => people.find((p) => p.email === hint),
      approver: (_, person) => people.find((p) => p.id === person.manager),
    },
    onApproval: (approval) => {
      asked.push(approval);
    },
    adminToken: "admin",
    fetch: world,
    defaultTenant: "acme",
    ...(store ? { store } : {}),
    ...overrides,
  });

const call = async (
  agent: AgentClient,
  method: string,
  path: string,
  body?: Record<string, unknown>,
) => ps.handle(await agent.request(method, `${PS}${path}`, body));

async function approvedTrip(agent: AgentClient, amount = 300_000) {
  const proposed = await call(agent, "POST", "/ps/mission", {
    description: "Sydney, up to $3,000",
    resources: [RESOURCE],
    login_hint: "sam@acme.example",
  });
  expect(proposed.status).toBe(202);
  const pendingPath = new URL(proposed.headers.get("location")!).pathname;
  expect((await call(agent, "GET", pendingPath)).status).toBe(202);
  await ps.decide("acme", asked.at(-1)!.id, {
    status: "approved",
    budget: { amount, ...USD },
    decided_by: "dana",
  });
  const approved = await call(agent, "GET", pendingPath);
  expect(approved.status).toBe(200);
  return (await approved.json()) as {
    s256: string;
    mission: string;
    person_tokens: Record<string, string>;
  };
}

describe("@introspection-sdk/aauth-person-server", () => {
  it("publishes its metadata and keys", async () => {
    const metadata = await (
      await ps.handle(new Request(`${PS}/.well-known/aauth-person.json`))
    ).json();
    expect(metadata).toMatchObject({
      issuer: PS,
      mission_endpoint: `${PS}/ps/mission`,
      person_token_endpoint: `${PS}/ps/person-token`,
      auth_token_endpoint: `${PS}/ps/token`,
    });
    expect(metadata.accept_signature_algs).toEqual(await acceptedHttp());
    const jwks = await (
      await ps.handle(new Request(`${PS}/.well-known/jwks.json`))
    ).json();
    // By default, as before: one Ed25519 key, and Ed25519 tokens.
    expect(jwks.keys).toEqual([
      expect.objectContaining({ kty: "OKP", crv: "Ed25519", alg: "Ed25519" }),
    ]);
    const trip = await approvedTrip(await AgentClient.create());
    expect(decodeProtectedHeader(trip.person_tokens[RESOURCE]!).alg).toBe(
      "Ed25519",
    );
  });

  it("runs a trip under one mission and its budget", async () => {
    const agent = await AgentClient.create();
    const trip = await approvedTrip(agent);
    expect(asked[0]).toMatchObject({
      kind: "mission",
      approver: { id: "dana" },
      person: { id: "sam" },
    });
    const bytes = Buffer.from(trip.mission, "base64url");
    expect(createHash("sha256").update(bytes).digest("base64url")).toBe(
      trip.s256,
    );
    expect(JSON.parse(bytes.toString())).toMatchObject({
      approved_resources: [RESOURCE],
      budget: { amount: 300_000 },
    });

    const presented = trip.person_tokens[RESOURCE]!;
    const person = (await jwtVerify(presented, createLocalJWKSet(ps.jwks())))
      .payload;
    expect(person).toMatchObject({
      aud: RESOURCE,
      mission_s256: trip.s256,
      tenant: "acme",
    });
    expect(person.sub).not.toBe("sam");

    // Within the budget: issued at once, and spent.
    const flight = await call(agent, "POST", "/ps/token", {
      resource_token: await resourceToken(agent, presented, 165_000),
      presented_token: presented,
    });
    expect(flight.status).toBe(200);
    const auth = decodeJwt(
      ((await flight.json()) as { auth_token: string }).auth_token,
    );
    expect(auth).toMatchObject({
      aud: RESOURCE,
      ps: PS,
      scope: "booking.reserve",
      budget: { amount: 165_000 },
    });

    // Over what is left: the approver is asked, with the resource's own summary.
    const hotel = await call(agent, "POST", "/ps/token", {
      resource_token: await resourceToken(agent, presented, 168_000),
      presented_token: presented,
    });
    expect(hotel.status).toBe(202);
    expect(asked.at(-1)).toMatchObject({
      kind: "auth_token",
      summary: "QT Sydney, 4 nights, $1,680",
    });
    await ps.decide("acme", asked.at(-1)!.id, { status: "approved" });
    const granted = await call(
      agent,
      "GET",
      new URL(hotel.headers.get("location")!).pathname,
    );
    expect(granted.status).toBe(200);
    expect((await ps.mission("acme", trip.s256))?.spent).toBe(333_000);

    // Completion is the person's to accept; nothing issues under the mission after.
    const done = await call(agent, "POST", `/ps/mission/${trip.s256}`, {
      action: "completion",
      summary: "Booked",
    });
    expect(done.status).toBe(202);
    expect(asked.at(-1)).toMatchObject({
      kind: "completion",
      approver: { id: "sam" },
    });
    await ps.decide("acme", asked.at(-1)!.id, { status: "approved" });
    const again = await call(agent, "POST", "/ps/person-token", {
      resource: RESOURCE,
      mission_s256: trip.s256,
    });
    expect(again.status).toBe(403);
    expect(((await again.json()) as { error: string }).error).toBe(
      "mission_terminated",
    );
  });

  it("issues nothing outside a mission, and fetches no keys for a resource the mission does not cover", async () => {
    const agent = await AgentClient.create();
    const tokenResponse = await call(agent, "POST", "/ps/person-token", {
      resource: RESOURCE,
      login_hint: "sam@acme.example",
    });
    const { person_token } = (await tokenResponse.json()) as {
      person_token: string;
    };
    const refused = await call(agent, "POST", "/ps/token", {
      resource_token: await resourceToken(agent, person_token, 100),
      presented_token: person_token,
    });
    expect(refused.status).toBe(403);
  });

  it("binds an agent key to one person, and a pending request to the key that asked", async () => {
    const agent = await AgentClient.create();
    const first = await call(agent, "POST", "/ps/person-token", {
      resource: RESOURCE,
      login_hint: "sam@acme.example",
    });
    expect(first.status).toBe(200);
    const other = await call(agent, "POST", "/ps/person-token", {
      resource: RESOURCE,
      login_hint: "dana@acme.example",
    });
    expect(other.status).toBe(403);

    const proposed = await call(agent, "POST", "/ps/mission", {
      description: "Trip",
      resources: [RESOURCE],
    });
    const stranger = await AgentClient.create();
    const peek = await call(
      stranger,
      "GET",
      new URL(proposed.headers.get("location")!).pathname,
    );
    expect(peek.status).toBe(404);
  });

  it("fetches nothing for a Signature-Key scheme other than jwt", async () => {
    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      fetched.push(String(input instanceof Request ? input.url : input));
      return new Response("{}");
    });
    try {
      const response = await ps.handle(
        new Request(`${PS}/ps/token`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Signature-Input":
              'sig=("@method" "@authority" "@path" "signature-key");created=1',
            Signature: "sig=:AAAA:",
            "Signature-Key":
              'sig=jwks_uri;id="http://169.254.169.254/latest";kid="k";dwk="x"',
          },
          body: "{}",
        }),
      );
      expect(response.status).toBe(401);
      expect(response.headers.get("signature-error")).toContain(
        "unsupported_scheme",
      );
      expect(fetched).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses an untrusted provider and a tampered body", async () => {
    const agent = await AgentClient.create();
    const outsider = await party("outsider");
    const untrusted = new AgentClient();
    untrusted.session = agent.session;
    untrusted.token = await outsider.sign(
      {
        iss: "https://other.example",
        dwk: "aauth-agent.json",
        sub: "aauth:x@other.example",
        cnf: { jwk: agent.session.publicJwk },
      },
      "aa-agent+jwt",
    );
    expect(
      (
        await call(untrusted, "POST", "/ps/person-token", {
          resource: RESOURCE,
        })
      ).status,
    ).toBe(401);

    const signed = await agent.request("POST", `${PS}/ps/person-token`, {
      resource: RESOURCE,
    });
    const tampered = new Request(signed.url, {
      method: "POST",
      headers: signed.headers,
      body: JSON.stringify({
        resource: RESOURCE,
        login_hint: "dana@acme.example",
      }),
    });
    expect((await ps.handle(tampered)).status).toBe(401);
  });

  it("serves the management routes only with the admin token", async () => {
    const agent = await AgentClient.create();
    await call(agent, "POST", "/ps/mission", {
      description: "Trip",
      resources: [RESOURCE],
      login_hint: "sam@acme.example",
    });
    expect((await ps.handle(new Request(`${PS}/ps/consent`))).status).toBe(401);
    const admin = { authorization: "Bearer admin" };
    const pending = (await (
      await ps.handle(
        new Request(`${PS}/ps/consent?status=pending`, { headers: admin }),
      )
    ).json()) as Approval[];
    expect(pending).toHaveLength(1);
    const decided = await ps.handle(
      new Request(`${PS}/ps/consent/${pending[0]!.id}/decision`, {
        method: "POST",
        headers: { ...admin, "Content-Type": "application/json" },
        body: JSON.stringify({
          decision: "approve",
          budget: { amount: 1000, ...USD },
        }),
      }),
    );
    expect(decided.status).toBe(200);
    const missions = (await (
      await ps.handle(new Request(`${PS}/ps/missions`, { headers: admin }))
    ).json()) as { s256: string }[];
    expect(missions).toHaveLength(1);
    const ended = await ps.handle(
      new Request(`${PS}/ps/missions/${missions[0]!.s256}`, {
        method: "PATCH",
        headers: admin,
      }),
    );
    expect(
      ((await ended.json()) as { completed_at?: number }).completed_at,
    ).toBeDefined();
  });

  it("hands out an approved auth token once, so an approval spends once", async () => {
    const agent = await AgentClient.create();
    const trip = await approvedTrip(agent, 100_000);
    const presented = trip.person_tokens[RESOURCE]!;
    const over = await call(agent, "POST", "/ps/token", {
      resource_token: await resourceToken(agent, presented, 150_000),
      presented_token: presented,
    });
    expect(over.status).toBe(202);
    await ps.decide("acme", asked.at(-1)!.id, { status: "approved" });
    const pendingPath = new URL(over.headers.get("location")!).pathname;
    expect((await call(agent, "GET", pendingPath)).status).toBe(200);
    for (let i = 0; i < 3; i++)
      expect((await call(agent, "GET", pendingPath)).status).toBe(410);
    expect((await ps.mission("acme", trip.s256))?.spent).toBe(150_000);
  });

  /** An approved request over a 1,000.00 trip budget, not yet collected. */
  async function approvedOverBudget(agent: AgentClient) {
    const trip = await approvedTrip(agent, 100_000);
    const presented = trip.person_tokens[RESOURCE]!;
    const over = await call(agent, "POST", "/ps/token", {
      resource_token: await resourceToken(agent, presented, 150_000),
      presented_token: presented,
    });
    expect(over.status).toBe(202);
    const id = asked.at(-1)!.id;
    await ps.decide("acme", id, { status: "approved" });
    expect((await ps.mission("acme", trip.s256))?.spent).toBe(0);
    return {
      trip,
      id,
      pendingPath: new URL(over.headers.get("location")!).pathname,
    };
  }

  it("issues an approved auth token only once its spend has landed", async () => {
    class DelaysSpend extends MemoryStore {
      gate?: Promise<void>;
      entered?: () => void;
      override async spend(
        tenant: string,
        s256: string,
        amount: number,
        withinBudget: boolean,
        at: number,
      ) {
        if (this.gate) {
          this.entered?.();
          await this.gate;
        }
        return super.spend(tenant, s256, amount, withinBudget, at);
      }
    }
    const store = new DelaysSpend();
    ps = await server(store);
    const agent = await AgentClient.create();
    const { trip, pendingPath } = await approvedOverBudget(agent);
    let release!: () => void;
    store.gate = new Promise((resolve) => (release = resolve));
    const entered = new Promise<void>((resolve) => (store.entered = resolve));
    let settled = false;
    const first = call(agent, "GET", pendingPath).then((r) => {
      settled = true;
      return r;
    });
    await entered;
    expect(settled).toBe(false);
    expect((await call(agent, "GET", pendingPath)).status).toBe(410);
    expect((await ps.mission("acme", trip.s256))?.spent).toBe(0);
    store.gate = undefined;
    release();
    const collected = await first;
    expect(collected.status).toBe(200);
    expect(
      ((await collected.json()) as { auth_token?: string }).auth_token,
    ).toBeDefined();
    expect((await ps.mission("acme", trip.s256))?.spent).toBe(150_000);
    expect((await call(agent, "GET", pendingPath)).status).toBe(410);
  });

  it("puts an approval back when its spend fails, and spends it once when collected", async () => {
    class FailsSpendOnce extends MemoryStore {
      fail = false;
      override async spend(
        tenant: string,
        s256: string,
        amount: number,
        withinBudget: boolean,
        at: number,
      ) {
        if (this.fail) {
          this.fail = false;
          throw new Error("the store is down");
        }
        return super.spend(tenant, s256, amount, withinBudget, at);
      }
    }
    const store = new FailsSpendOnce();
    ps = await server(store);
    const agent = await AgentClient.create();
    const { trip, id, pendingPath } = await approvedOverBudget(agent);
    store.fail = true;
    const failed = await call(agent, "GET", pendingPath);
    expect(failed.status).toBe(500);
    expect(await failed.json()).not.toHaveProperty("auth_token");
    expect((await ps.approval("acme", id))?.status).toBe("approved");
    expect((await ps.mission("acme", trip.s256))?.spent).toBe(0);
    const collected = await call(agent, "GET", pendingPath);
    expect(collected.status).toBe(200);
    expect(
      ((await collected.json()) as { auth_token?: string }).auth_token,
    ).toBeDefined();
    expect((await ps.mission("acme", trip.s256))?.spent).toBe(150_000);
    expect((await call(agent, "GET", pendingPath)).status).toBe(410);
  });

  it("issues and spends nothing for an approval whose mission has ended", async () => {
    const agent = await AgentClient.create();
    const { trip, id, pendingPath } = await approvedOverBudget(agent);
    await ps.terminate("acme", trip.s256);
    const poll = await call(agent, "GET", pendingPath);
    expect(poll.status).toBe(403);
    expect(((await poll.json()) as { error: string }).error).toBe(
      "mission_terminated",
    );
    expect((await ps.approval("acme", id))?.status).toBe("approved");
    expect((await ps.mission("acme", trip.s256))?.spent).toBe(0);
  });

  it("puts an approval back when its mission ends as it is collected", async () => {
    class EndsBeforeSpend extends MemoryStore {
      end = false;
      override async spend(
        tenant: string,
        s256: string,
        amount: number,
        withinBudget: boolean,
        at: number,
      ) {
        if (this.end) await this.endMission(tenant, s256, at);
        return super.spend(tenant, s256, amount, withinBudget, at);
      }
    }
    const store = new EndsBeforeSpend();
    ps = await server(store);
    const agent = await AgentClient.create();
    const { trip, id, pendingPath } = await approvedOverBudget(agent);
    store.end = true;
    const poll = await call(agent, "GET", pendingPath);
    expect(poll.status).toBe(403);
    expect(((await poll.json()) as { error: string }).error).toBe(
      "mission_terminated",
    );
    expect((await ps.approval("acme", id))?.status).toBe("approved");
    expect((await ps.mission("acme", trip.s256))?.spent).toBe(0);
  });

  it("decides an approval once, however many answers arrive", async () => {
    const agent = await AgentClient.create();
    await call(agent, "POST", "/ps/mission", {
      description: "Trip",
      resources: [RESOURCE],
      login_hint: "sam@acme.example",
    });
    const id = asked.at(-1)!.id;
    const results = await Promise.allSettled([
      ps.decide("acme", id, { status: "approved" }),
      ps.decide("acme", id, { status: "approved" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    // A loser that made a mission before losing ends it.
    const live = (await ps.missions("acme")).filter(
      (m) => m.completed_at === undefined,
    );
    expect(live).toHaveLength(1);
  });

  it("issues no person tokens under a mission that has ended", async () => {
    const agent = await AgentClient.create();
    const proposed = await call(agent, "POST", "/ps/mission", {
      description: "Trip",
      resources: [RESOURCE],
      login_hint: "sam@acme.example",
    });
    const decided = await ps.decide("acme", asked.at(-1)!.id, {
      status: "approved",
    });
    await ps.terminate("acme", decided.mission_s256!);
    const poll = await call(
      agent,
      "GET",
      new URL(proposed.headers.get("location")!).pathname,
    );
    expect(poll.status).toBe(403);
    expect(((await poll.json()) as { error: string }).error).toBe(
      "mission_terminated",
    );
  });

  it("keeps another key under the same agent away from someone else's mission", async () => {
    const sams = await AgentClient.create();
    const trip = await approvedTrip(sams);
    const danas = await AgentClient.create();
    expect(
      (
        await call(danas, "POST", "/ps/person-token", {
          resource: RESOURCE,
          login_hint: "dana@acme.example",
        })
      ).status,
    ).toBe(200);
    const update = await call(danas, "POST", `/ps/mission/${trip.s256}`, {
      action: "update",
      description: "Rebook for Dana",
    });
    expect(update.status).toBe(404);
  });

  it("keeps identical missions approved together apart", async () => {
    const propose = async (hint: string) => {
      const agent = await AgentClient.create();
      await call(agent, "POST", "/ps/mission", {
        description: "Sydney",
        resources: [RESOURCE],
        login_hint: hint,
      });
      const decided = await ps.decide("acme", asked.at(-1)!.id, {
        status: "approved",
      });
      return decided.mission_s256!;
    };
    const sams = await propose("sam@acme.example");
    const ended = await ps.terminate("acme", sams);
    const danas = await propose("dana@acme.example");
    expect(danas).not.toBe(sams);
    expect(await ps.mission("acme", sams)).toMatchObject({
      person: { id: "sam" },
      completed_at: ended.completed_at,
    });
  });

  it("never replaces a mission in the store", async () => {
    const store = new MemoryStore();
    const mission = (person: string): Mission => ({
      s256: "h",
      tenant: "acme",
      mission: "{}",
      agent_id: "aauth:travel@agents.example",
      person: { id: person },
      resources: [],
      spent: 0,
      log: [],
      expires_at: Number.MAX_SAFE_INTEGER,
    });
    expect(await store.insertMission("acme", mission("sam"))).toBe(true);
    await store.endMission("acme", "h", 10);
    expect(await store.insertMission("acme", mission("dana"))).toBe(false);
    expect(await store.mission("acme", "h")).toMatchObject({
      person: { id: "sam" },
      completed_at: 10,
    });
  });

  it("ends the mission a decision made when the decision loses the race", async () => {
    class LosesNextTransition extends MemoryStore {
      lose = false;
      override async transitionApproval(
        tenant: string,
        expected: ApprovalState,
        next: Approval,
      ) {
        if (this.lose) {
          this.lose = false;
          return false;
        }
        return super.transitionApproval(tenant, expected, next);
      }
    }
    const store = new LosesNextTransition();
    ps = await server(store);
    const agent = await AgentClient.create();
    await call(agent, "POST", "/ps/mission", {
      description: "Trip",
      resources: [RESOURCE],
      login_hint: "sam@acme.example",
    });
    const id = asked.at(-1)!.id;
    store.lose = true;
    await expect(
      ps.decide("acme", id, { status: "approved" }),
    ).rejects.toMatchObject({
      status: 409,
    });
    const missions = await store.missions("acme");
    expect(missions).toHaveLength(1);
    expect(missions[0]!.completed_at).toBeDefined();
    expect((await store.approval("acme", id))?.status).toBe("pending");
  });

  it("keeps each tenant's records apart in the store", async () => {
    const store = new MemoryStore();
    const mission = (person: string, tenant: string): Mission => ({
      s256: "h",
      tenant,
      mission: "{}",
      agent_id: "aauth:travel@agents.example",
      person: { id: person },
      resources: [],
      spent: 0,
      log: [],
      expires_at: Number.MAX_SAFE_INTEGER,
    });
    expect(await store.insertMission("acme", mission("sam", "acme"))).toBe(
      true,
    );
    expect(await store.insertMission("globex", mission("dana", "globex"))).toBe(
      true,
    );
    expect(
      await store.insertMission("default", mission("lee", "default")),
    ).toBe(true);
    expect(await store.mission("acme", "h")).toMatchObject({
      person: { id: "sam" },
    });
    expect(await store.mission("globex", "h")).toMatchObject({
      person: { id: "dana" },
    });
    expect(await store.mission("default", "h")).toMatchObject({
      person: { id: "lee" },
    });
    await store.endMission("acme", "h", 10);
    expect((await store.mission("globex", "h"))?.completed_at).toBeUndefined();
    expect(await store.missions("acme")).toHaveLength(1);
    expect(await store.missions("initech")).toHaveLength(0);

    const sam = { id: "sam", name: "Sam" };
    expect(await store.bind("acme", "jkt", sam)).toEqual(sam);
    expect(await store.bind("acme", "jkt", { id: "dana" })).toEqual(sam);
    expect(await store.binding("acme", "jkt")).toEqual(sam);
    expect(await store.binding("globex", "jkt")).toBeUndefined();
    expect(await store.binding("default", "jkt")).toBeUndefined();
    expect(await store.bind("globex", "jkt", { id: "dana" })).toEqual({
      id: "dana",
    });
  });

  /** Sam's trip, proposed and approved under tenant `acme`. */
  async function acmeTrip(agent: AgentClient) {
    const proposed = await call(agent, "POST", "/ps/mission", {
      description: "Sydney",
      resources: [RESOURCE],
      login_hint: "sam@acme.example",
      tenant: "acme",
    });
    expect(proposed.status).toBe(202);
    const pendingPath = new URL(proposed.headers.get("location")!).pathname;
    expect(pendingPath).toContain("/pending/acme/");
    expect((await call(agent, "GET", pendingPath)).status).toBe(202);
    const id = asked.at(-1)!.id;
    expect(asked.at(-1)).toMatchObject({ tenant: "acme" });
    const decided = await ps.decide("acme", id, {
      status: "approved",
      budget: { amount: 1000, ...USD },
    });
    expect(decided.decided_at).toBeDefined();
    const approved = await call(agent, "GET", pendingPath);
    expect(approved.status).toBe(200);
    const trip = (await approved.json()) as {
      s256: string;
      person_tokens: Record<string, string>;
    };
    return { id, trip };
  }

  it("asks, decides and issues under the tenant the agent names", async () => {
    const agent = await AgentClient.create();
    const { id, trip } = await acmeTrip(agent);
    const presented = trip.person_tokens[RESOURCE]!;
    expect(decodeJwt(presented)).toMatchObject({
      mission_s256: trip.s256,
      tenant: "acme",
    });
    expect(await ps.mission("acme", trip.s256)).toMatchObject({
      tenant: "acme",
    });
    expect(await ps.mission("globex", trip.s256)).toBeUndefined();
    expect(await ps.missions("globex")).toHaveLength(0);
    for (const tenant of ["globex", "default"])
      await expect(
        ps.decide(tenant, id, { status: "denied" }),
      ).rejects.toMatchObject({ status: 404 });

    const admin = { authorization: "Bearer admin" };
    const listed = async (query: string) =>
      (await (
        await ps.handle(
          new Request(`${PS}/ps/missions${query}`, { headers: admin }),
        )
      ).json()) as Mission[];
    expect(await listed("?tenant=acme")).toHaveLength(1);
    expect(await listed("?tenant=globex")).toHaveLength(0);
    // Unnamed, the management routes are under the default tenant.
    expect(await listed("")).toHaveLength(1);
    expect((await call(agent, "GET", `/ps/pending/%E0/${id}`)).status).toBe(
      400,
    );

    const booked = await call(agent, "POST", "/ps/token", {
      resource_token: await resourceToken(agent, presented, 500),
      presented_token: presented,
      tenant: "acme",
    });
    expect(booked.status).toBe(200);
    expect(
      decodeJwt(((await booked.json()) as { auth_token: string }).auth_token),
    ).toMatchObject({ tenant: "acme" });
  });

  it("keeps the tenant the directory gives a person", async () => {
    const store = new MemoryStore();
    ps = await server(store);
    const agent = await AgentClient.create();
    const jkt = await thumbprint(agent.session.publicJwk);
    const refused = [
      await call(agent, "POST", "/ps/mission", {
        description: "Sydney",
        resources: [RESOURCE],
        login_hint: "sam@acme.example",
        tenant: "globex",
      }),
      await call(agent, "POST", "/ps/person-token", {
        resource: RESOURCE,
        login_hint: "sam@acme.example",
        tenant: "globex",
      }),
    ];
    for (const response of refused) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: "invalid_request",
        detail: "this person is not in that tenant",
      });
    }
    expect(asked).toHaveLength(0);
    expect(await store.approvals("globex")).toHaveLength(0);
    expect(await store.binding("globex", jkt)).toBeUndefined();

    const { trip } = await acmeTrip(agent);
    expect(decodeJwt(trip.person_tokens[RESOURCE]!).tenant).toBe("acme");
    expect(await store.binding("acme", jkt)).toMatchObject({
      id: "sam",
      tenant: "acme",
    });
    // Naming none is being under the default, which is not Sam's tenant either.
    ps = await server(store, { defaultTenant: "default" });
    const other = await AgentClient.create();
    const unnamed = await call(other, "POST", "/ps/mission", {
      description: "Sydney",
      resources: [RESOURCE],
      login_hint: "sam@acme.example",
    });
    expect(unnamed.status).toBe(403);
    expect(
      await store.binding("default", await thumbprint(other.session.publicJwk)),
    ).toBeUndefined();
  });

  it("refuses an auth token request under another tenant than its presented token's", async () => {
    const agent = await AgentClient.create();
    const { trip } = await acmeTrip(agent);
    const presented = trip.person_tokens[RESOURCE]!;
    const request = async (tenant: string) =>
      call(agent, "POST", "/ps/token", {
        resource_token: await resourceToken(agent, presented, 500),
        presented_token: presented,
        tenant,
      });
    const refused = await request("globex");
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe(
      "invalid_resource_token",
    );
    expect((await ps.mission("acme", trip.s256))?.spent).toBe(0);
    // An empty tenant names none, so the request is under the default: acme.
    const unnamed = await request("");
    expect(unnamed.status).toBe(200);
    expect((await ps.mission("acme", trip.s256))?.spent).toBe(500);
  });

  it("issues under a tenant the directory stamps when the agent names none", async () => {
    const agent = await AgentClient.create();
    const trip = await approvedTrip(agent);
    const presented = trip.person_tokens[RESOURCE]!;
    expect(decodeJwt(presented).tenant).toBe("acme");
    expect(await ps.mission("acme", trip.s256)).toBeDefined();
    expect(await ps.mission("default", trip.s256)).toBeUndefined();
    const booked = await call(agent, "POST", "/ps/token", {
      resource_token: await resourceToken(agent, presented, 1000),
      presented_token: presented,
    });
    expect(booked.status).toBe(200);
    const { auth_token } = (await booked.json()) as { auth_token: string };
    expect(decodeJwt(auth_token)).toMatchObject({
      aud: RESOURCE,
      tenant: "acme",
    });
    expect((await ps.mission("acme", trip.s256))?.spent).toBe(1000);
  });

  it("refuses a request naming no tenant when every request must name one", async () => {
    const store = new MemoryStore();
    ps = await server(store, { requireTenant: true });
    const agent = await AgentClient.create();
    const jkt = await thumbprint(agent.session.publicJwk);
    const propose = (tenant?: string) =>
      call(agent, "POST", "/ps/mission", {
        description: "Sydney",
        resources: [RESOURCE],
        login_hint: "sam@acme.example",
        ...(tenant !== undefined ? { tenant } : {}),
      });
    for (const unnamed of [await propose(), await propose("")]) {
      expect(unnamed.status).toBe(400);
      expect(await unnamed.json()).toMatchObject({
        error: "invalid_request",
        detail: "name the tenant",
      });
    }
    expect(asked).toHaveLength(0);
    expect(await store.binding("acme", jkt)).toBeUndefined();
    expect(await store.binding("default", jkt)).toBeUndefined();
    expect((await call(agent, "GET", `/ps/pending/${randomId()}`)).status).toBe(
      400,
    );

    const named = await propose("acme");
    expect(named.status).toBe(202);
    expect(new URL(named.headers.get("location")!).pathname).toContain(
      "/pending/acme/",
    );
    expect(await store.approvals("acme")).toHaveLength(1);
  });

  it("puts a request naming no tenant under the default tenant", async () => {
    ps = await createPersonServer({
      issuer: PS,
      basePath: "/ps",
      trustedAgentProviders: [PROVIDER],
      directory: { person: (hint) => ({ id: hint }) },
      onApproval: (approval) => {
        asked.push(approval);
      },
      fetch: world,
    });
    expect(DEFAULT_TENANT).toBe("default");
    const agent = await AgentClient.create();
    const proposed = await call(agent, "POST", "/ps/mission", {
      description: "Sydney",
      resources: [RESOURCE],
      login_hint: "lee",
    });
    expect(proposed.status).toBe(202);
    const pendingPath = new URL(proposed.headers.get("location")!).pathname;
    expect(pendingPath).toContain("/pending/default/");
    expect(asked.at(-1)).toMatchObject({ tenant: "default" });
    // The short pending URL is the default tenant's too.
    const id = asked.at(-1)!.id;
    expect((await call(agent, "GET", `/ps/pending/${id}`)).status).toBe(202);
    await ps.decide("default", id, { status: "approved" });
    const approved = await call(agent, "GET", pendingPath);
    expect(approved.status).toBe(200);
    const { person_tokens } = (await approved.json()) as {
      person_tokens: Record<string, string>;
    };
    // A default the agent never named is not a tenant claim.
    expect(decodeJwt(person_tokens[RESOURCE]!)).not.toHaveProperty("tenant");
  });
});

describe("@introspection-sdk/aauth-person-server token shape and lifetimes", () => {
  const HOURS = 60 * 60;
  const longLived = () =>
    AgentClient.create(undefined, {
      exp: Math.floor(Date.now() / 1000) + 4 * HOURS,
    });

  it("issues tokens for no more than an hour, however long it is configured", async () => {
    ps = await server(undefined, { tokenTtlSeconds: 2 * HOURS });
    const agent = await longLived();
    const trip = await approvedTrip(agent);
    const person = decodeJwt(trip.person_tokens[RESOURCE]!);
    expect(Number(person.exp) - Number(person.iat)).toBe(HOURS);
  });

  it("refuses an agent token without a jti", async () => {
    const agent = await AgentClient.create(undefined, { jti: undefined });
    const response = await call(agent, "POST", "/ps/mission", {
      description: "Sydney",
      resources: [RESOURCE],
      login_hint: "sam@acme.example",
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("signature-error")).toContain("invalid_jwt");
  });

  it("judges a presented token by its own clock", async () => {
    let clock = Math.floor(Date.now() / 1000);
    ps = await server(undefined, { now: () => clock });
    const agent = await longLived();
    const trip = await approvedTrip(agent);
    const presented = trip.person_tokens[RESOURCE]!;
    clock += 2 * HOURS;
    const response = await call(agent, "POST", "/ps/token", {
      resource_token: await resourceToken(agent, presented, 1_000),
      presented_token: presented,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: "expired_presented_token",
    });
  });

  it("refuses a presented token without a jti, of another kind, or that lives over an hour", async () => {
    const pem = generateKeyPairSync("ed25519")
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    ps = await server(undefined, { signingKey: pem });
    const key = await importPKCS8(pem, "Ed25519");
    const agent = await AgentClient.create();
    const trip = await approvedTrip(agent);
    const issued = decodeJwt(trip.person_tokens[RESOURCE]!);
    const iat = Math.floor(Date.now() / 1000);
    for (const [typ, claims] of [
      ["aa-person+jwt", { jti: undefined }],
      ["aa-agent+jwt", {}],
      ["aa-person+jwt", { iat: iat - HOURS, exp: iat + 600 }],
    ] as const) {
      const presented = await new SignJWT({ ...issued, ...claims })
        .setProtectedHeader({ alg: "Ed25519", typ })
        .sign(key);
      const response = await call(agent, "POST", "/ps/token", {
        resource_token: await resourceToken(agent, presented, 1_000),
        presented_token: presented,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: "invalid_presented_token",
      });
    }
  });

  it("refuses a resource token without a jti", async () => {
    const agent = await AgentClient.create();
    const trip = await approvedTrip(agent);
    const presented = trip.person_tokens[RESOURCE]!;
    const response = await call(agent, "POST", "/ps/token", {
      resource_token: await resourceToken(agent, presented, 1_000, {
        jti: undefined,
      }),
      presented_token: presented,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: "invalid_resource_token",
      detail: expect.stringContaining("jti"),
    });
  });

  it("copies the resource token's account into the auth token", async () => {
    const agent = await AgentClient.create();
    const trip = await approvedTrip(agent);
    const presented = trip.person_tokens[RESOURCE]!;
    const response = await call(agent, "POST", "/ps/token", {
      resource_token: await resourceToken(agent, presented, 1_000, {
        account: "acct-7",
      }),
      presented_token: presented,
    });
    expect(response.status).toBe(200);
    const { auth_token } = (await response.json()) as { auth_token: string };
    expect(decodeJwt(auth_token)).toMatchObject({ account: "acct-7" });
  });

  it("answers each decision once, and 410 after", async () => {
    const agent = await AgentClient.create();
    const proposed = await call(agent, "POST", "/ps/mission", {
      description: "Sydney",
      resources: [RESOURCE],
      login_hint: "sam@acme.example",
    });
    await ps.decide("acme", asked.at(-1)!.id, { status: "approved" });
    const path = new URL(proposed.headers.get("location")!).pathname;
    const approved = await call(agent, "GET", path);
    expect(approved.status).toBe(200);
    const { s256 } = (await approved.json()) as { s256: string };
    const again = await call(agent, "GET", path);
    expect(again.status).toBe(410);
    expect(await again.json()).toMatchObject({ error: "invalid_code" });

    const done = await call(agent, "POST", `/ps/mission/${s256}`, {
      action: "completion",
    });
    await ps.decide("acme", asked.at(-1)!.id, { status: "approved" });
    const donePath = new URL(done.headers.get("location")!).pathname;
    expect((await call(agent, "GET", donePath)).status).toBe(200);
    expect((await call(agent, "GET", donePath)).status).toBe(410);

    const refused = await call(agent, "POST", "/ps/mission", {
      description: "Paris",
      resources: [RESOURCE],
    });
    await ps.decide("acme", asked.at(-1)!.id, { status: "denied" });
    const refusedPath = new URL(refused.headers.get("location")!).pathname;
    expect((await call(agent, "GET", refusedPath)).status).toBe(403);
    expect((await call(agent, "GET", refusedPath)).status).toBe(410);

    const byStatus = async (status: string) =>
      (await ps.approvals("acme"))
        .filter((a) => a.status === status)
        .map((a) => a.kind);
    expect(await byStatus("approved")).toEqual(["mission", "completion"]);
    expect(await byStatus("denied")).toEqual(["mission"]);
    expect(
      (await ps.approvals("acme")).every((a) => a.collected === true),
    ).toBe(true);
  });

  it("verifies a poll for a tenant that needs percent-encoding as it was addressed", async () => {
    const tenant = "org:project";
    ps = await server(undefined, {
      directory: {
        person: (hint) =>
          hint === "sam@acme.example" ? { id: "sam", name: "Sam" } : undefined,
      },
    });
    const agent = await AgentClient.create();
    const proposed = await call(agent, "POST", "/ps/mission", {
      description: "Sydney",
      resources: [RESOURCE],
      login_hint: "sam@acme.example",
      tenant,
    });
    expect(proposed.status).toBe(202);
    const location = proposed.headers.get("location")!;
    expect(location).toContain("org%3Aproject");
    const path = new URL(location).pathname;
    expect((await call(agent, "GET", path)).status).toBe(202);
    await ps.decide(tenant, asked.at(-1)!.id, { status: "approved" });
    expect((await call(agent, "GET", path)).status).toBe(200);
  });
});

describe.runIf(supported)(
  "@introspection-sdk/aauth-person-server with ML-DSA-65",
  () => {
    /** What a resource fetches to verify this Person Server's tokens: its own routes. */
    const fromPs = (input: string) => ps.handle(new Request(input));

    it("signs person and auth tokens with an ML-DSA-65 key, publishes its Ed25519 one too, and @aauth/resource verifies them", async () => {
      ps = await server(undefined, {
        signingKey: pem("ml-dsa-65"),
        additionalSigningKeys: [pem("ed25519")],
      });
      const metadata = await (
        await fromPs(`${PS}/.well-known/aauth-person.json`)
      ).json();
      expect(metadata.accept_signature_algs).toEqual(await acceptedHttp());
      expect(ps.jwks().keys.map((k) => [k.kty, k.alg])).toEqual([
        ["AKP", "ML-DSA-65"],
        ["OKP", "Ed25519"],
      ]);
      const agent = await AgentClient.create();
      const trip = await approvedTrip(agent);
      const presented = trip.person_tokens[RESOURCE]!;
      expect(decodeProtectedHeader(presented)).toMatchObject({
        alg: "ML-DSA-65",
        typ: "aa-person+jwt",
        kid: ps.jwks().keys[0]!.kid,
      });
      const jkt = await thumbprint(agent.session.publicJwk);
      const person = await verifyToken({
        jwt: presented,
        httpSignatureThumbprint: jkt,
        resource: RESOURCE,
        accept: ["person"],
        fetch: fromPs,
      });
      expect(person).toMatchObject({ type: "person", mission_s256: trip.s256 });

      // The presented ML-DSA-65 person token is this Person Server's own, and the auth token follows it.
      const issued = await call(agent, "POST", "/ps/token", {
        resource_token: await resourceToken(agent, presented, 165_000),
        presented_token: presented,
      });
      expect(issued.status).toBe(200);
      const { auth_token } = (await issued.json()) as { auth_token: string };
      expect(decodeProtectedHeader(auth_token).alg).toBe("ML-DSA-65");
      expect(
        await verifyToken({
          jwt: auth_token,
          httpSignatureThumbprint: jkt,
          resource: RESOURCE,
          accept: ["auth"],
          fetch: fromPs,
        }),
      ).toMatchObject({ type: "auth", ps: PS, scope: "booking.reserve" });
    });

    it.runIf(httpSignatures)(
      "serves an agent whose session key is ML-DSA-65, end to end",
      async () => {
        const agent = await AgentClient.createMlDsa();
        const trip = await approvedTrip(agent);
        const presented = trip.person_tokens[RESOURCE]!;
        expect(decodeJwt(presented).cnf).toEqual({
          jwk: agent.session.publicJwk,
        });
        const issued = await call(agent, "POST", "/ps/token", {
          resource_token: await resourceToken(agent, presented, 165_000),
          presented_token: presented,
        });
        expect(issued.status).toBe(200);
        const { auth_token } = (await issued.json()) as { auth_token: string };
        expect(decodeJwt(auth_token).cnf).toEqual({
          jwk: agent.session.publicJwk,
        });
      },
    );

    it.runIf(httpSignatures)(
      "refuses ML-DSA-65 where it is configured not to accept it",
      async () => {
        ps = await server(undefined, {
          httpSignatureAlgorithms: ["Ed25519"],
          jwtAlgorithms: ["Ed25519"],
        });
        const refused = await call(
          await AgentClient.createMlDsa(),
          "POST",
          "/ps/mission",
          {
            description: "Sydney",
            resources: [RESOURCE],
            login_hint: "sam@acme.example",
          },
        );
        expect(refused.status).toBe(401);
        expect(refused.headers.get("signature-error")).toContain(
          "unsupported_algorithm",
        );
        expect(refused.headers.get("accept-signature-alg")).toBe("Ed25519");
        const metadata = await (
          await fromPs(`${PS}/.well-known/aauth-person.json`)
        ).json();
        expect(metadata.accept_signature_algs).toEqual(["Ed25519"]);
      },
    );
  },
);
