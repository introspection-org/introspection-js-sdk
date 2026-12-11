/**
 * The partner as a workload platform: it signs a Workload Authorization Grant
 * for one of its own agents and presents it to the Introspection Control
 * Plane, which verifies it against {@link WAG_PLATFORM_ISSUER}'s JWKS.
 */
import "server-only";

import { type JWK, SignJWT } from "jose";

import { SIGNING_ALG, signingKey } from "@/lib/signing-key";
import { WAG_TYP } from "@/lib/wag";

export const WAG_PLATFORM_ISSUER = (
  process.env.WAG_PLATFORM_ISSUER || "http://localhost:3200/api/workload"
).replace(/\/+$/, "");
const WAG_TTL_SECONDS = 5 * 60;

const workloadKey = () => signingKey("WAG_PLATFORM_PRIVATE_JWK");

export async function workloadJwks(): Promise<{ keys: JWK[] }> {
  return { keys: [(await workloadKey()).publicJwk] };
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
  const { privateKey, publicJwk } = await workloadKey();
  return new SignJWT({
    ...(claims.scope ? { scope: claims.scope } : {}),
    ...(claims.nickname ? { nickname: claims.nickname } : {}),
  })
    .setProtectedHeader({ alg: SIGNING_ALG, typ: WAG_TYP, kid: publicJwk.kid })
    .setIssuer(WAG_PLATFORM_ISSUER)
    .setSubject(claims.sub)
    .setAudience(claims.aud)
    .setIssuedAt()
    .setExpirationTime(`${WAG_TTL_SECONDS}s`)
    .setJti(crypto.randomUUID())
    .sign(privateKey);
}
