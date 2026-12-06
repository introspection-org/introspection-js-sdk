/**
 * ML-DSA-65 (FIPS 204, JOSE per RFC 9964) in @introspection-sdk/aauth-protocol:
 * loading keys, their JWKs and thumbprints, signing and verifying tokens and
 * RFC 9421 request signatures, binding each `alg` to its key type, and the
 * clear refusal on a runtime without it. Nothing crosses a network boundary:
 * key discovery is answered by a stubbed fetch (exception 1 in AGENTS.md).
 */
import { createHash } from "node:crypto";

import { clearMetadataCache } from "@aauth/resource";
import { fetch as signedFetch } from "@hellocoop/httpsig";
import {
  acceptedAlgorithms,
  accepting,
  DEFAULT_ALGORITHMS,
  isMlDsa,
  loadSigner,
  pemAlgorithm,
  type Signer,
  Unauthorized,
  verifyAAuthToken,
  verifySignature,
} from "@introspection-sdk/aauth-protocol";
import {
  type JWK,
  SignJWT,
  calculateJwkThumbprint,
  createLocalJWKSet,
  decodeProtectedHeader,
  importJWK,
  jwtVerify,
} from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { httpSignatures, pem, supported } from "./ml-dsa-support.js";

/**
 * RFC 9964 Appendix A.1's ML-DSA-65 key, and its `kid`: the all-zero seed,
 * built as PKCS#8 (the ML-DSA-65 seed-only prefix, then 32 zero bytes).
 */
const PKCS8_LABEL = "PRIVATE KEY";
const RFC9964_PEM = [
  `-----BEGIN ${PKCS8_LABEL}-----`,
  ...(Buffer.concat([
    Buffer.from("3034020100300b060960864801650304031204228020", "hex"),
    Buffer.alloc(32),
  ])
    .toString("base64")
    .match(/.{1,64}/g) ?? []),
  `-----END ${PKCS8_LABEL}-----`,
].join("\n");
const RFC9964_KID = "Suiu29qbfuaBaR4Ats-c6XQBePB_OpAxAwcTR_0KXVM";

const ISSUER = "https://ps.example";
const PROVIDER = "https://agents.example";
const RESOURCE = "https://booking.example";

describe("algorithm lists", () => {
  it("accepts only fully-specified algorithms it can verify", () => {
    expect(DEFAULT_ALGORITHMS).toEqual(["Ed25519", "ES256", "ML-DSA-65"]);
    expect(acceptedAlgorithms()).toEqual(DEFAULT_ALGORITHMS);
    expect(acceptedAlgorithms(["ML-DSA-65", "ML-DSA-65"])).toEqual([
      "ML-DSA-65",
    ]);
    for (const bad of [["none"], ["HS256"], ["EdDSA"], ["ML-DSA-87"], []])
      expect(() => acceptedAlgorithms(bad)).toThrow();
    expect(isMlDsa("ML-DSA-65")).toBe(true);
    expect(isMlDsa("ML-DSA-87")).toBe(false);
  });

  it("reads each key's algorithm from its PKCS#8 PEM", () => {
    expect(pemAlgorithm(RFC9964_PEM)).toBe("ML-DSA-65");
    expect(pemAlgorithm(pem("ed25519"))).toBe("Ed25519");
    expect(() => pemAlgorithm("not a key")).toThrow();
  });

  it("keeps Ed25519 the default, alone, as before", async () => {
    const signer = await loadSigner(undefined, "ps-1");
    expect(signer).toMatchObject({ alg: "Ed25519", algorithms: ["Ed25519"] });
    expect(signer.jwks.keys).toEqual([
      expect.objectContaining({ kty: "OKP", crv: "Ed25519", alg: "Ed25519" }),
    ]);
    const token = await signer.sign({ iss: ISSUER }, "JWT");
    expect(decodeProtectedHeader(token)).toEqual({
      alg: "Ed25519",
      typ: "JWT",
      kid: "ps-1",
    });
  });
});

describe.runIf(!supported)("ML-DSA-65 on a runtime without it", () => {
  it("refuses an ML-DSA-65 key with a clear error, and accepts only the rest", async () => {
    await expect(loadSigner(RFC9964_PEM)).rejects.toThrow(
      /ML-DSA-65 needs a WebCrypto that implements ML-DSA \(Node\.js 24\.7 or later\)/,
    );
    await expect(loadSigner({ signingAlgorithm: "ML-DSA-65" })).rejects.toThrow(
      /Node\.js 24\.7/,
    );
    expect((await accepting()).jwt).toEqual(["Ed25519", "ES256"]);
    await expect(accepting({ jwtAlgorithms: ["ML-DSA-65"] })).rejects.toThrow(
      /Node\.js 24\.7/,
    );
  });
});

describe.runIf(supported)("ML-DSA-65 keys and tokens", () => {
  it("loads RFC 9964's example key, with its kid, publishing no private member", async () => {
    const signer = await loadSigner(RFC9964_PEM);
    expect(signer.kid).toBe(RFC9964_KID);
    const [jwk] = signer.jwks.keys;
    expect(jwk).toEqual({
      kty: "AKP",
      alg: "ML-DSA-65",
      pub: expect.any(String),
      kid: RFC9964_KID,
      use: "sig",
    });
    expect(Buffer.from(jwk!.pub as string, "base64url")).toHaveLength(1952);
    expect(jwk!.pub).not.toMatch(/=/);
    // RFC 7638 over RFC 9964 §6's required members, in lexicographic order.
    const members = JSON.stringify({
      alg: jwk!.alg,
      kty: jwk!.kty,
      pub: jwk!.pub,
    });
    expect(createHash("sha256").update(members).digest("base64url")).toBe(
      RFC9964_KID,
    );
    expect(await calculateJwkThumbprint(jwk!)).toBe(RFC9964_KID);
  });

  it("signs with the configured key and publishes every key", async () => {
    const signer = await loadSigner({
      signingKey: pem("ml-dsa-65"),
      additionalSigningKeys: [pem("ed25519")],
    });
    expect(signer.alg).toBe("ML-DSA-65");
    expect(signer.algorithms).toEqual(["ML-DSA-65", "Ed25519"]);
    expect(signer.jwks.keys.map((k) => k.kty)).toEqual(["AKP", "OKP"]);
    for (const key of signer.jwks.keys) {
      expect(key).not.toHaveProperty("d");
      expect(key).not.toHaveProperty("priv");
      expect(key.kid).toBe(await calculateJwkThumbprint(key));
    }
    const token = await signer.sign({ iss: ISSUER }, "aa-person+jwt");
    expect(decodeProtectedHeader(token)).toEqual({
      alg: "ML-DSA-65",
      typ: "aa-person+jwt",
      kid: signer.kid,
    });
    const { payload } = await jwtVerify(token, createLocalJWKSet(signer.jwks), {
      algorithms: [...DEFAULT_ALGORITHMS],
    });
    expect(payload.iss).toBe(ISSUER);
    await expect(
      loadSigner({ signingKey: pem("ed25519"), signingAlgorithm: "ML-DSA-65" }),
    ).rejects.toThrow(/is Ed25519, not ML-DSA-65/);
  });

  it("binds each alg to its key type, both ways, in a mixed JWKS", async () => {
    const ml = await loadSigner({ signingAlgorithm: "ML-DSA-65" });
    const ed = await loadSigner();
    const jwks = createLocalJWKSet({
      keys: [...ml.jwks.keys, ...ed.jwks.keys],
    });
    const verify = (token: string) =>
      jwtVerify(token, jwks, { algorithms: [...DEFAULT_ALGORITHMS] });
    // Each verifies under its own key.
    await verify(await ml.sign({}, "JWT"));
    await verify(await ed.sign({}, "JWT"));
    // An ML-DSA-65 header naming the OKP key, and an Ed25519 one naming the AKP key.
    const mislabelled = await new SignJWT({})
      .setProtectedHeader({ alg: "ML-DSA-65", kid: ed.kid })
      .sign(await importJWK(ml.privateJwk, "ML-DSA-65"));
    await expect(verify(mislabelled)).rejects.toThrow();
    const forged = await new SignJWT({})
      .setProtectedHeader({ alg: "Ed25519", kid: ml.kid })
      .sign(await importJWK(ed.privateJwk, "Ed25519"));
    await expect(verify(forged)).rejects.toThrow();
    // An allowlist without ML-DSA-65 refuses it, whatever key it names.
    await expect(
      jwtVerify(await ml.sign({}, "JWT"), jwks, { algorithms: ["Ed25519"] }),
    ).rejects.toThrow();
  });

  it("refuses a tampered token", async () => {
    const ml = await loadSigner({ signingAlgorithm: "ML-DSA-65" });
    const token = await ml.sign({ sub: "sam" }, "JWT");
    const [header, , signature] = token.split(".");
    const payload = Buffer.from(JSON.stringify({ sub: "dana" })).toString(
      "base64url",
    );
    await expect(
      jwtVerify(
        `${header}.${payload}.${signature}`,
        createLocalJWKSet(ml.jwks),
      ),
    ).rejects.toThrow(/signature verification failed/);
  });
});

/** The documents key discovery reads, served by a stubbed global fetch. */
let documents: Record<string, unknown>;

beforeEach(() => {
  documents = {};
  clearMetadataCache();
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = documents[url];
    return body
      ? Response.json(body)
      : new Response("not found", { status: 404 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** Serve `signer`'s keys as the server `id`, under `dwk`. */
function publish(id: string, dwk: string, signer: Signer) {
  documents[`${id}/.well-known/${dwk}`] = {
    issuer: id,
    jwks_uri: `${id}/jwks.json`,
  };
  documents[`${id}/jwks.json`] = signer.jwks;
}

/** A unique server identifier, so key caches never answer for another test. */
const fresh = (name: string) =>
  `https://${name}-${crypto.randomUUID().slice(0, 8)}.example`;

const toRequest = (url: string, headers: Headers, body?: string) =>
  new Request(url, {
    method: body === undefined ? "GET" : "POST",
    headers,
    ...(body === undefined ? {} : { body }),
  });

describe.runIf(httpSignatures)("ML-DSA-65 HTTP message signatures", () => {
  const verifyAt = (request: Request, body?: string, accepted?: string[]) => {
    const { host, pathname } = new URL(request.url);
    return verifySignature(request, body, host, pathname, accepted);
  };

  it("signs as sig=jwks_uri, and verifies with the key the JWKS names", async () => {
    const id = fresh("ps");
    const signer = await loadSigner({ signingAlgorithm: "ML-DSA-65" });
    publish(id, "aauth-person.json", signer);
    const url = `${RESOURCE}/r3/1?x=1`;
    const headers = await signer.signRequest(
      { url },
      { type: "jwks_uri", id, dwk: "aauth-person.json" },
    );
    expect(headers.get("signature-key")).toBe(
      `sig=jwks_uri;id="${id}";dwk="aauth-person.json";kid="${signer.kid}"`,
    );
    expect(headers.get("signature-input")).toMatch(
      /^sig=\("@method" "@authority" "@path" "signature-key"\);created=\d+$/,
    );
    const signature = /^sig=:(.+):$/.exec(headers.get("signature")!)![1]!;
    expect(Buffer.from(signature, "base64")).toHaveLength(3309);
    const signed = await verifyAt(toRequest(url, headers));
    expect(signed).toMatchObject({
      verified: true,
      keyType: "jwks_uri",
      jwks_uri: { id, kid: signer.kid, dwk: "aauth-person.json" },
      thumbprint: signer.kid,
    });
  });

  it("covers a body with content-digest, and refuses a tampered one", async () => {
    const id = fresh("ps");
    const signer = await loadSigner({ signingAlgorithm: "ML-DSA-65" });
    publish(id, "aauth-person.json", signer);
    const url = `${RESOURCE}/token`;
    const body = '{"resource_token":"x"}';
    const headers = await signer.signRequest(
      {
        url,
        method: "POST",
        body,
        headers: { "Content-Type": "application/json" },
      },
      { type: "jwks_uri", id, dwk: "aauth-person.json" },
    );
    expect((await verifyAt(toRequest(url, headers, body), body)).verified).toBe(
      true,
    );
    // @hellocoop/httpsig reports a body that does not match its digest as invalid_input.
    const tampered = '{"resource_token":"y"}';
    await expect(
      verifyAt(toRequest(url, headers, tampered), tampered),
    ).rejects.toMatchObject({ status: 401 });
    const moved = toRequest(`${RESOURCE}/other`, headers, body);
    await expect(verifyAt(moved, body)).rejects.toBeInstanceOf(Unauthorized);
  });

  it("takes the algorithm from the key, and names what it accepts when it refuses", async () => {
    const provider = await loadSigner();
    const session = await loadSigner({ signingAlgorithm: "ML-DSA-65" });
    const iat = Math.floor(Date.now() / 1000);
    const jwt = await provider.sign(
      { iss: PROVIDER, exp: iat + 600, cnf: { jwk: session.jwks.keys[0] } },
      "aa-agent+jwt",
    );
    const url = `${RESOURCE}/book`;
    const headers = await session.signRequest({ url }, { type: "jwt", jwt });
    const signed = await verifyAt(toRequest(url, headers));
    expect(signed).toMatchObject({ verified: true, keyType: "jwt" });
    expect(signed.thumbprint).toBe(session.kid);
    expect(signed.jwt?.raw).toBe(jwt);
    // Refused where only Ed25519 is accepted, with Accept-Signature-Alg.
    const refused = await verifyAt(toRequest(url, headers), undefined, [
      "Ed25519",
    ]).catch((err: Unauthorized) => err);
    expect(refused).toMatchObject({
      status: 401,
      error: "unsupported_algorithm",
    });
    expect((refused as Unauthorized).headers["Accept-Signature-Alg"]).toBe(
      "Ed25519",
    );
    // A Signature-Input `alg` parameter changes nothing: it is covered, never consulted.
    const lying = new Headers(headers);
    lying.set(
      "signature-input",
      `${headers.get("signature-input")};alg="ed25519"`,
    );
    await expect(verifyAt(toRequest(url, lying))).rejects.toMatchObject({
      error: "invalid_signature",
    });
  });
});

describe.runIf(supported)("AAuth tokens bound to an ML-DSA-65 key", () => {
  /** An agent token from `provider` binding `session`, and the PS's person token for it. */
  async function tokens(provider: Signer, ps: Signer, session: JWK) {
    const iat = Math.floor(Date.now() / 1000);
    const common = { iat, exp: iat + 600, jti: crypto.randomUUID() };
    const agent = await provider.sign(
      {
        ...common,
        iss: providerId,
        dwk: "aauth-agent.json",
        sub: "aauth:travel@agents.example",
        cnf: { jwk: session },
      },
      "aa-agent+jwt",
    );
    const person = await ps.sign(
      {
        ...common,
        iss: psId,
        dwk: "aauth-person.json",
        aud: RESOURCE,
        sub: "directed-sam",
        cnf: { jwk: session },
        mission_s256: "m",
      },
      "aa-person+jwt",
    );
    const auth = await ps.sign(
      {
        ...common,
        iss: psId,
        dwk: "aauth-person.json",
        aud: RESOURCE,
        ps: psId,
        sub: "directed-sam",
        scope: "booking.reserve",
        cnf: { jwk: session },
      },
      "aa-auth+jwt",
    );
    return { agent, person, auth };
  }

  let providerId: string;
  let psId: string;

  beforeEach(() => {
    providerId = fresh("agents");
    psId = fresh("ps");
  });

  it("verifies each token type, signed with ML-DSA-65 or Ed25519", async () => {
    const provider = await loadSigner();
    const ps = await loadSigner({
      signingAlgorithm: "ML-DSA-65",
      additionalSigningKeys: [pem("ed25519")],
    });
    publish(providerId, "aauth-agent.json", provider);
    publish(psId, "aauth-person.json", ps);
    for (const session of [
      await loadSigner({ signingAlgorithm: "ML-DSA-65" }),
      await loadSigner(),
    ]) {
      const jwk = session.jwks.keys[0]!;
      const issued = await tokens(provider, ps, jwk);
      for (const [kind, jwt] of Object.entries(issued)) {
        const token = await verifyAAuthToken({
          jwt,
          httpSignatureThumbprint: session.kid,
          resource: RESOURCE,
          accept: [kind as "agent"],
        });
        expect(token).toMatchObject({ type: kind, cnf: { jwk } });
      }
    }
  });

  it("refuses a token whose key is not the request's, or tampered, or not accepted", async () => {
    const provider = await loadSigner();
    const ps = await loadSigner({ signingAlgorithm: "ML-DSA-65" });
    publish(providerId, "aauth-agent.json", provider);
    publish(psId, "aauth-person.json", ps);
    const session = await loadSigner({ signingAlgorithm: "ML-DSA-65" });
    const { person } = await tokens(provider, ps, session.jwks.keys[0]!);
    const options = {
      jwt: person,
      httpSignatureThumbprint: session.kid,
      resource: RESOURCE,
      accept: ["person" as const],
    };
    await expect(
      verifyAAuthToken({ ...options, httpSignatureThumbprint: "other" }),
    ).rejects.toMatchObject({ code: "key_binding_failed" });
    const [header, payload, signature] = person.split(".");
    const flipped = `${header}.${payload!.slice(0, -2)}${payload!.slice(-2) === "fQ" ? "fX" : "fQ"}.${signature}`;
    await expect(
      verifyAAuthToken({ ...options, jwt: flipped }),
    ).rejects.toThrow();
    await expect(
      verifyAAuthToken({ ...options, algorithms: ["Ed25519"] }),
    ).rejects.toMatchObject({ code: "invalid_person_token" });
    await expect(
      verifyAAuthToken({ ...options, resource: "https://elsewhere.example" }),
    ).rejects.toMatchObject({ code: "aud_mismatch" });
  });
});

describe("Ed25519 request signatures", () => {
  const verifyAt = (request: Request) => {
    const { host, pathname } = new URL(request.url);
    return verifySignature(request, undefined, host, pathname);
  };

  it("still verifies Ed25519, through @hellocoop/httpsig", async () => {
    const provider = await loadSigner();
    const session = await loadSigner();
    const iat = Math.floor(Date.now() / 1000);
    const jwt = await provider.sign(
      { iss: PROVIDER, exp: iat + 600, cnf: { jwk: session.jwks.keys[0] } },
      "aa-agent+jwt",
    );
    const url = `${RESOURCE}/book`;
    const { headers } = await signedFetch(url, {
      signingKey: session.privateJwk as JsonWebKey,
      signatureKey: { type: "jwt", jwt },
      dryRun: true,
    });
    expect(await verifyAt(toRequest(url, headers))).toMatchObject({
      verified: true,
      thumbprint: session.kid,
    });
  });
});

describe.runIf(supported && !httpSignatures)(
  "ML-DSA-65 before @hellocoop/httpsig implements it",
  () => {
    it("signs requests with an Ed25519 key published beside the ML-DSA-65 one", async () => {
      const id = fresh("ps");
      const signer = await loadSigner({
        signingAlgorithm: "ML-DSA-65",
        additionalSigningKeys: [pem("ed25519")],
      });
      publish(id, "aauth-person.json", signer);
      const ed25519 = signer.jwks.keys[1]!.kid!;
      const url = `${RESOURCE}/r3/1`;
      const headers = await signer.signRequest(
        { url },
        { type: "jwks_uri", id, dwk: "aauth-person.json" },
      );
      expect(headers.get("signature-key")).toContain(`kid="${ed25519}"`);
      const { host, pathname } = new URL(url);
      expect(
        await verifySignature(
          toRequest(url, headers),
          undefined,
          host,
          pathname,
        ),
      ).toMatchObject({ verified: true, thumbprint: ed25519 });
    });

    it("says why it cannot sign or verify ML-DSA-65 requests", async () => {
      const signer = await loadSigner({ signingAlgorithm: "ML-DSA-65" });
      await expect(
        signer.signRequest(
          { url: `${RESOURCE}/r3/1` },
          { type: "jwks_uri", id: ISSUER, dwk: "aauth-person.json" },
        ),
      ).rejects.toThrow(
        /@hellocoop\/httpsig cannot sign requests with ML-DSA-65/,
      );
      const defaults = await accepting();
      expect(defaults.jwt).toContain("ML-DSA-65");
      expect(defaults.http).toEqual(["Ed25519", "ES256"]);
      await expect(
        accepting({ httpSignatureAlgorithms: ["ML-DSA-65"] }),
      ).rejects.toThrow(/@hellocoop\/httpsig cannot verify ML-DSA-65/);
    });
  },
);
