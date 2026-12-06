/**
 * Verifying an AAuth token presented with `sig=jwt` (agent, person or auth
 * token): `@aauth/resource`'s `verifyToken`, behind an algorithm allowlist,
 * and the same checks here for a token whose `cnf.jwk` is an ML-DSA (AKP)
 * key, which `verifyToken` declines.
 */
import {
  AAuthTokenError,
  type TokenKind,
  type VerifiedToken,
  type VerifyTokenOptions,
  discoverJwks,
  isServerIdentifier,
  verifyToken,
} from "@aauth/resource";
import {
  type JWK,
  type JWTPayload,
  calculateJwkThumbprint,
  decodeJwt,
  decodeProtectedHeader,
  importJWK,
  jwtVerify,
} from "jose";

import { DEFAULT_ALGORITHMS, isMlDsa } from "./algorithms.js";

const KINDS: Record<string, TokenKind> = {
  "aa-agent+jwt": "agent",
  "aa-person+jwt": "person",
  "aa-auth+jwt": "auth",
};
const DWKS: Record<TokenKind, readonly string[]> = {
  agent: ["aauth-agent.json"],
  person: ["aauth-person.json"],
  auth: ["aauth-person.json", "aauth-access.json"],
};
const fail = (code: string, detail: string) =>
  new AAuthTokenError(code, detail);

/** `options`, and the JWS algorithms the token may be signed with (default `DEFAULT_ALGORITHMS`). */
export interface AAuthTokenOptions extends VerifyTokenOptions {
  algorithms?: readonly string[];
}

/**
 * An AAuth token, verified as `@aauth/resource`'s `verifyToken` verifies it,
 * signed with one of `algorithms`; with an ML-DSA `cnf.jwk`, verified here
 * with the same checks. The header's `alg` must be the issuer key's.
 */
export async function verifyAAuthToken(
  options: AAuthTokenOptions,
): Promise<VerifiedToken> {
  const { algorithms = DEFAULT_ALGORITHMS, ...rest } = options;
  let header: { alg?: string; typ?: string; kid?: string };
  let claims: JWTPayload;
  try {
    header = decodeProtectedHeader(options.jwt);
    claims = decodeJwt(options.jwt);
  } catch {
    throw fail("malformed_token", "Value is not a well-formed JWT");
  }
  const kind = KINDS[String(header.typ)];
  const code = kind ? `invalid_${kind}_token` : "unsupported_token_type";
  if (typeof header.alg !== "string" || !algorithms.includes(header.alg))
    throw fail(code, `alg ${String(header.alg)} is not accepted here`);
  const cnf = (claims.cnf as { jwk?: JWK } | undefined)?.jwk;
  if (cnf?.kty !== "AKP") return verifyToken(rest);
  if (!kind) throw fail("unsupported_token_type", `Unknown JWT typ`);
  if (!options.accept.includes(kind))
    throw fail(
      "token_type_not_accepted",
      `A ${header.typ} is not accepted here`,
    );
  return verifyMlDsaBound(options, header, claims, kind, cnf);
}

/** Whether two strings are equal, in time that depends only on their lengths. */
function sameText(a: string, b: string): boolean {
  let differ = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    differ |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return differ === 0;
}

const text = (claims: JWTPayload, name: string) => {
  const value = claims[name];
  return typeof value === "string" && value ? value : undefined;
};

/** The claims every kind requires, refused before anything is fetched. */
function required(claims: JWTPayload, kind: TokenKind, code: string) {
  const need = (name: string) => {
    const value = text(claims, name);
    if (!value) throw fail(code, `Missing required claim: ${name}`);
    return value;
  };
  const iss = need("iss");
  const dwk = need("dwk");
  if (!DWKS[kind].includes(dwk)) throw fail(code, `Unexpected dwk "${dwk}"`);
  if (typeof claims.iat !== "number" || typeof claims.exp !== "number")
    throw fail(code, "Missing required claim: iat or exp");
  need("sub");
  if (kind === "person") {
    need("aud");
    need("jti");
  }
  if (kind === "auth") {
    if (!claims.aud) throw fail(code, "Missing required claim: aud");
    if (!isServerIdentifier(need("ps")))
      throw fail(code, "ps is not a valid HTTPS server identifier");
  }
  const ps = text(claims, "ps");
  if (kind === "agent" && ps !== undefined && !isServerIdentifier(ps))
    throw fail(code, "ps is not a valid HTTPS server identifier");
  if (
    kind === "person" &&
    (claims.scope !== undefined || claims.account !== undefined)
  )
    throw fail(code, "A person token MUST NOT carry scope or account");
  if (!isServerIdentifier(iss))
    throw fail(code, `iss is not a valid HTTPS server identifier: ${iss}`);
  return { iss, dwk };
}

/** A token binding an ML-DSA key: the checks `verifyToken` makes, in its order. */
async function verifyMlDsaBound(
  options: AAuthTokenOptions,
  header: { alg?: string; typ?: string; kid?: string },
  claims: JWTPayload,
  kind: TokenKind,
  cnf: JWK,
): Promise<VerifiedToken> {
  const code = `invalid_${kind}_token`;
  const { iss, dwk } = required(claims, kind, code);
  if (!isMlDsa(cnf.alg) || typeof cnf.pub !== "string")
    throw fail(code, "cnf.jwk is not an ML-DSA key this verifier supports");
  if (
    !sameText(
      await calculateJwkThumbprint(cnf),
      options.httpSignatureThumbprint,
    )
  )
    throw fail(
      "key_binding_failed",
      "cnf.jwk thumbprint does not match HTTP signature key",
    );
  const kid = header.kid || undefined;
  const discover = (refresh?: "unknown_kid") =>
    discoverJwks({
      iss,
      dwk,
      fetch: options.fetch,
      keyResolver: options.keyResolver,
      errorCode: code,
      kid,
      ...(refresh ? { refresh } : {}),
    });
  let jwks = await discover();
  if (kid && !jwks.keys.some((k) => k.kid === kid))
    jwks = await discover("unknown_kid");
  const key = kid
    ? jwks.keys.find((k) => k.kid === kid)
    : jwks.keys.length === 1
      ? jwks.keys[0]
      : undefined;
  if (!key) throw fail(code, `No key ${kid ?? "without a kid"} in issuer JWKS`);
  if (typeof key.alg === "string" && key.alg !== header.alg)
    throw fail(code, `JWKS key alg "${key.alg}" disagrees with JWT header alg`);
  const now = options.now ?? Math.floor(Date.now() / 1000);
  try {
    await jwtVerify(options.jwt, await importJWK(key, header.alg), {
      algorithms: [String(header.alg)],
      clockTolerance: 0,
      typ: String(header.typ),
      currentDate: new Date(now * 1000),
    });
  } catch (err) {
    if ((err as { code?: string }).code === "ERR_JWT_EXPIRED")
      throw fail("token_expired", "Token has expired");
    throw fail(
      code,
      `JWT signature verification failed: ${(err as Error).message}`,
    );
  }
  const iat = claims.iat as number;
  if (iat > now + (options.clockToleranceSeconds ?? 60))
    throw fail("clock_skew", "Token iat is ahead of this verifier's clock");
  const aud = claims.aud;
  if (
    kind !== "agent" &&
    !(
      aud === options.resource ||
      (Array.isArray(aud) && aud.includes(options.resource))
    )
  )
    throw fail("aud_mismatch", "Token aud does not match this resource");
  return verified(claims, kind, { iss, dwk, cnf });
}

/** The verified token, shaped as `verifyToken` returns it. */
function verified(
  claims: JWTPayload,
  kind: TokenKind,
  { iss, dwk, cnf }: { iss: string; dwk: string; cnf: JWK },
): VerifiedToken {
  const optional = (names: string[]) =>
    Object.fromEntries(
      names.flatMap((name) => {
        const value = text(claims, name);
        return value ? [[name, value]] : [];
      }),
    );
  const base = {
    iss,
    dwk,
    cnf: { jwk: cnf },
    iat: claims.iat as number,
    exp: claims.exp as number,
    claims: claims as Record<string, unknown>,
    sub: String(claims.sub),
    ...optional(["jti"]),
  };
  if (kind === "agent")
    return { type: "agent", ...base, ...optional(["ps", "parent_agent"]) };
  if (kind === "person")
    return {
      type: "person",
      ...base,
      aud: String(claims.aud),
      jti: String(claims.jti),
      ...optional(["mission_s256", "tenant"]),
    };
  return {
    type: "auth",
    ...base,
    aud: claims.aud as string | string[],
    ps: String(claims.ps),
    ...optional([
      "scope",
      "account",
      "mission_s256",
      "tenant",
      "r3_uri",
      "r3_s256",
    ]),
    ...(claims.r3_granted ? { r3_granted: claims.r3_granted } : {}),
    ...(claims.r3_per_call ? { r3_per_call: claims.r3_per_call } : {}),
  } as VerifiedToken;
}
