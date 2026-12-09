/**
 * The partner as a workload platform: it signs a Workload Authorization Grant
 * for one of its own agents and presents it to the Introspection Control
 * Plane, which verifies it against {@link WAG_PLATFORM_ISSUER}'s JWKS.
 */
import "server-only";

import {
  type CryptoKey,
  type JWK,
  SignJWT,
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  importJWK,
} from "jose";

import { WAG_TYP } from "@/lib/wag";

export const WAG_PLATFORM_ISSUER = (
  process.env.WAG_PLATFORM_ISSUER ?? "http://localhost:3200/api/workload"
).replace(/\/+$/, "");
const ALG = "ES256";
const WAG_TTL_SECONDS = 5 * 60;

interface WorkloadKey {
  privateKey: CryptoKey;
  publicJwk: JWK;
}

async function loadKey(): Promise<WorkloadKey> {
  const configured = process.env.WAG_PLATFORM_PRIVATE_JWK;
  if (configured) {
    const jwk = JSON.parse(configured) as JWK;
    const publicPart: JWK = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
    const kid = jwk.kid ?? (await calculateJwkThumbprint(publicPart));
    return {
      privateKey: (await importJWK(jwk, ALG)) as CryptoKey,
      publicJwk: { ...publicPart, kid, alg: ALG, use: "sig" },
    };
  }
  const { privateKey, publicKey } = await generateKeyPair(ALG, {
    extractable: true,
  });
  const publicJwk = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(publicJwk);
  return { privateKey, publicJwk: { ...publicJwk, kid, alg: ALG, use: "sig" } };
}

// Shared across route bundles through globalThis; a generated key changes on
// every restart, so a deployment sets WAG_PLATFORM_PRIVATE_JWK.
const STATE_KEY = Symbol.for("introspection-example-auth.workload-key");
const globalState = globalThis as typeof globalThis & {
  [STATE_KEY]?: Promise<WorkloadKey>;
};
const workloadKey = (globalState[STATE_KEY] ??= loadKey());

export async function workloadJwks(): Promise<{ keys: JWK[] }> {
  return { keys: [(await workloadKey).publicJwk] };
}

export interface WorkloadGrantClaims {
  /** The agent this platform vouches for, e.g. `agent/demo`. */
  sub: string;
  aud: string;
  scope?: string;
  nickname?: string;
}

export async function signWorkloadGrant(
  claims: WorkloadGrantClaims,
): Promise<string> {
  const { privateKey, publicJwk } = await workloadKey;
  return new SignJWT({
    ...(claims.scope ? { scope: claims.scope } : {}),
    ...(claims.nickname ? { nickname: claims.nickname } : {}),
  })
    .setProtectedHeader({ alg: ALG, typ: WAG_TYP, kid: publicJwk.kid })
    .setIssuer(WAG_PLATFORM_ISSUER)
    .setSubject(claims.sub)
    .setAudience(claims.aud)
    .setIssuedAt()
    .setExpirationTime(`${WAG_TTL_SECONDS}s`)
    .setJti(crypto.randomUUID())
    .sign(privateKey);
}
