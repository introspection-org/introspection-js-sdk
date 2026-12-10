/**
 * The partner as a Workload Authorization Grant authorization server
 * (draft-carleton-workload-authz-grant): verifies the WAG the platform signs
 * for one of its runtimes, and issues the partner's own access token that
 * /api/mcp accepts.
 */
import "server-only";

import {
  type CryptoKey,
  type JWTPayload,
  SignJWT,
  createRemoteJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  errors,
  generateKeyPair,
  jwtVerify,
} from "jose";

export const GRANT_TYPE_JWT_BEARER =
  "urn:ietf:params:oauth:grant-type:jwt-bearer";
export const GRANT_PROFILE_WAG = "urn:ietf:params:oauth:grant-profile:wag";
export const WAG_TYP = "oauth-wag+jwt";
const ACCESS_TOKEN_TYP = "at+jwt";

export const WAG_AS_ISSUER = (
  process.env.WAG_AS_ISSUER || "http://localhost:3200/api/wag"
).replace(/\/+$/, "");
export const MCP_SERVER_URL =
  process.env.MCP_SERVER_URL || "http://localhost:3200/api/mcp";

/** The scopes this server grants; a WAG's `scope` claim is narrowed to these. */
const ALLOWED_SCOPES = (process.env.WAG_ALLOWED_SCOPES || "get_value set_value")
  .split(/\s+/)
  .filter(Boolean);

// ML-DSA-65 verifies only where the runtime's WebCrypto implements it (Node 24.7+).
const WAG_ALGORITHMS = ["ES256", "ES384", "ES512", "ML-DSA-65"];
const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

/**
 * Registered platform issuers, each `{CP}/v1/applications/{client_id}`. The
 * JWKS is derived from the registration, never from the token.
 */
const TRUSTED_ISSUERS = new Map(
  (process.env.WAG_TRUSTED_ISSUERS || "")
    .split(",")
    .map((iss) => iss.trim().replace(/\/+$/, ""))
    .filter(Boolean)
    .map((iss) => [
      iss,
      createRemoteJWKSet(new URL(`${iss}/.well-known/jwks.json`)),
    ]),
);

interface WagServerState {
  signingKey: Promise<{ publicKey: CryptoKey; privateKey: CryptoKey }>;
  /** jti → exp (seconds), so a replay is refused until the WAG expires. */
  seenJtis: Map<string, number>;
}

// Next bundles each route separately, so module state is kept on globalThis to
// share one key between /api/wag/token and /api/mcp. It lives in memory: a
// multi-instance deployment needs a persistent key and a shared replay store.
const STATE_KEY = Symbol.for("introspection-example-auth.wag-server");
const globalState = globalThis as typeof globalThis & {
  [STATE_KEY]?: WagServerState;
};
const state = (globalState[STATE_KEY] ??= {
  signingKey: generateKeyPair("ES256"),
  seenJtis: new Map(),
});

/** An RFC 6749 §5.2 token error; the description says who must act. */
export class WagTokenError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
  ) {
    super(description);
  }
}

export interface VerifiedWag {
  iss: string;
  sub: string;
  exp: number;
  scope?: string;
  nickname?: string;
  project?: string;
  runtime_group?: string;
}

function normalizeTyp(typ: unknown): string {
  return typeof typ === "string"
    ? typ.toLowerCase().replace(/^application\//, "")
    : "";
}

function optionalString(payload: JWTPayload, claim: string) {
  const value = payload[claim];
  return typeof value === "string" && value ? value : undefined;
}

function claimFailure(err: unknown): WagTokenError {
  if (err instanceof errors.JWTExpired) {
    return new WagTokenError(
      "invalid_grant",
      "The assertion has expired; the platform must sign a fresh one.",
    );
  }
  if (err instanceof errors.JWTClaimValidationFailed) {
    const fix =
      err.claim === "aud"
        ? `the platform's connector must set its assertion audience to ${WAG_AS_ISSUER}`
        : "the platform must sign a conforming assertion";
    return new WagTokenError(
      "invalid_grant",
      `Claim "${err.claim}" is invalid (${err.reason}); ${fix}.`,
    );
  }
  if (
    err instanceof errors.JWSSignatureVerificationFailed ||
    err instanceof errors.JWKSNoMatchingKey ||
    err instanceof errors.JOSEAlgNotAllowed ||
    err instanceof errors.JOSENotSupported
  ) {
    return new WagTokenError(
      "invalid_grant",
      `The signature did not verify against the issuer's published JWKS (${err.message}); the platform must sign with a key it publishes, using one of ${WAG_ALGORITHMS.join(", ")}.`,
    );
  }
  if (err instanceof errors.JWKSTimeout || err instanceof errors.JOSEError) {
    return new WagTokenError(
      "invalid_grant",
      `The issuer's JWKS could not be read (${err.message}); this server's admin must check it can reach the registered issuer.`,
    );
  }
  if (err instanceof DOMException && err.name === "NotSupportedError") {
    return new WagTokenError(
      "invalid_grant",
      `This server's runtime cannot verify the assertion's algorithm (${err.message}); its admin must run Node 24.7+ for ML-DSA-65, or the platform must sign with ES256.`,
    );
  }
  throw err;
}

/** Verify a platform-signed WAG; throws {@link WagTokenError}. */
export async function verifyWag(assertion: string): Promise<VerifiedWag> {
  let typ: unknown;
  let iss: unknown;
  try {
    typ = decodeProtectedHeader(assertion).typ;
    iss = decodeJwt(assertion).iss;
  } catch {
    throw new WagTokenError(
      "invalid_grant",
      "The assertion is not a JWT; the platform must send a signed WAG.",
    );
  }
  if (normalizeTyp(typ) !== WAG_TYP) {
    throw new WagTokenError(
      "invalid_grant",
      `The assertion's typ must be "${WAG_TYP}"; the platform must sign a Workload Authorization Grant.`,
    );
  }
  const jwks = typeof iss === "string" ? TRUSTED_ISSUERS.get(iss) : undefined;
  if (typeof iss !== "string" || !jwks) {
    throw new WagTokenError(
      "invalid_grant",
      `Issuer ${JSON.stringify(iss)} is not registered here; this server's admin must add it to WAG_TRUSTED_ISSUERS.`,
    );
  }

  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(assertion, jwks, {
      issuer: iss,
      audience: WAG_AS_ISSUER,
      algorithms: WAG_ALGORITHMS,
      requiredClaims: ["sub", "exp", "iat", "jti"],
    }));
  } catch (err) {
    throw claimFailure(err);
  }

  const now = Math.floor(Date.now() / 1000);
  for (const [jti, exp] of state.seenJtis) {
    if (exp < now) state.seenJtis.delete(jti);
  }
  const jti = payload.jti as string;
  if (state.seenJtis.has(jti)) {
    throw new WagTokenError(
      "invalid_grant",
      "The assertion's jti was already used; the platform must sign a new WAG for each exchange.",
    );
  }
  state.seenJtis.set(jti, payload.exp as number);

  return {
    iss,
    sub: payload.sub as string,
    exp: payload.exp as number,
    scope: optionalString(payload, "scope"),
    nickname: optionalString(payload, "nickname"),
    project: optionalString(payload, "project"),
    runtime_group: optionalString(payload, "runtime_group"),
  };
}

/** The WAG's requested scope (or all of ours when it names none), narrowed further by the form's `scope`. */
export function grantedScope(wag: VerifiedWag, requested?: string): string[] {
  const fromWag = wag.scope ? wag.scope.split(/\s+/) : ALLOWED_SCOPES;
  const fromForm = requested ? new Set(requested.split(/\s+/)) : undefined;
  return ALLOWED_SCOPES.filter(
    (scope) => fromWag.includes(scope) && (!fromForm || fromForm.has(scope)),
  );
}

export interface IssuedAccessToken {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
}

export async function issueAccessToken(
  wag: VerifiedWag,
  scope: string[],
): Promise<IssuedAccessToken> {
  const { privateKey } = await state.signingKey;
  const now = Math.floor(Date.now() / 1000);
  const exp = Math.min(now + ACCESS_TOKEN_TTL_SECONDS, wag.exp + 60);
  const access_token = await new SignJWT({
    scope: scope.join(" "),
    client_id: wag.iss,
    ...(wag.nickname ? { nickname: wag.nickname } : {}),
    ...(wag.project ? { project: wag.project } : {}),
    ...(wag.runtime_group ? { runtime_group: wag.runtime_group } : {}),
  })
    .setProtectedHeader({ alg: "ES256", typ: ACCESS_TOKEN_TYP })
    .setIssuer(WAG_AS_ISSUER)
    .setAudience(MCP_SERVER_URL)
    .setSubject(wag.sub)
    .setIssuedAt(now)
    .setExpirationTime(exp)
    .setJti(crypto.randomUUID())
    .sign(privateKey);
  return {
    access_token,
    token_type: "Bearer",
    expires_in: exp - now,
    scope: scope.join(" "),
  };
}

export function isWagAccessToken(token: string): boolean {
  try {
    return normalizeTyp(decodeProtectedHeader(token).typ) === ACCESS_TOKEN_TYP;
  } catch {
    return false;
  }
}

/** Verify an access token this server issued; null when it is not valid. */
export async function verifyAccessToken(
  token: string,
): Promise<{ sub: string; scope: string[] } | null> {
  const { publicKey } = await state.signingKey;
  try {
    const { payload } = await jwtVerify(token, publicKey, {
      issuer: WAG_AS_ISSUER,
      audience: MCP_SERVER_URL,
      algorithms: ["ES256"],
      typ: ACCESS_TOKEN_TYP,
      requiredClaims: ["sub", "exp"],
    });
    return {
      sub: payload.sub as string,
      scope: (optionalString(payload, "scope") ?? "").split(/\s+/),
    };
  } catch (err) {
    if (err instanceof errors.JOSEError) return null;
    throw err;
  }
}
