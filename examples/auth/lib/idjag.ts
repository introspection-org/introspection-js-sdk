/**
 * The partner as an enterprise identity provider: it signs an Identity
 * Assertion JWT Authorization Grant (ID-JAG,
 * draft-ietf-oauth-identity-assertion-authz-grant) for one of its signed-in
 * people and presents it to the Introspection Control Plane, which verifies it
 * against {@link ENTERPRISE_IDP_ISSUER}'s JWKS and mints a token for that
 * person as a `customer` member.
 */
import "server-only";

import { type JWK, SignJWT } from "jose";

import { controlPlaneUrl } from "@/lib/config";
import { SIGNING_ALG, signingKey } from "@/lib/signing-key";

export const IDJAG_TYP = "oauth-id-jag+jwt";
export const ENTERPRISE_IDP_ISSUER = (
  process.env.ENTERPRISE_IDP_ISSUER || "http://localhost:3200/api/enterprise"
).replace(/\/+$/, "");
const IDJAG_TTL_SECONDS = 5 * 60;

const enterpriseKey = () => signingKey("ENTERPRISE_IDP_PRIVATE_JWK");

export async function enterpriseJwks(): Promise<{ keys: JWK[] }> {
  return { keys: [(await enterpriseKey()).publicJwk] };
}

/**
 * The `aud` an ID-JAG must carry: the Control Plane's issuer as an
 * authorization server, read from its RFC 8414 metadata.
 */
export async function controlPlaneIssuer(): Promise<string> {
  const response = await fetch(
    `${controlPlaneUrl()}/.well-known/oauth-authorization-server`,
    { cache: "no-store" },
  );
  if (!response.ok) {
    throw new Error(
      `CP authorization server metadata returned ${response.status}: ${await response.text()}`,
    );
  }
  const { issuer } = (await response.json()) as { issuer?: string };
  if (!issuer)
    throw new Error("CP authorization server metadata has no issuer");
  return issuer;
}

export interface IdJagClaims {
  /** The person, as this IdP knows them. */
  sub: string;
  /** The Control Plane's issuer. */
  aud: string;
  /** The application the grant is for. */
  clientId: string;
  scope?: string;
  email?: string;
  name?: string;
}

export async function signIdJag(claims: IdJagClaims): Promise<string> {
  const { privateKey, publicJwk } = await enterpriseKey();
  return new SignJWT({
    client_id: claims.clientId,
    ...(claims.scope ? { scope: claims.scope } : {}),
    ...(claims.email ? { email: claims.email } : {}),
    ...(claims.name ? { name: claims.name } : {}),
  })
    .setProtectedHeader({
      alg: SIGNING_ALG,
      typ: IDJAG_TYP,
      kid: publicJwk.kid,
    })
    .setIssuer(ENTERPRISE_IDP_ISSUER)
    .setSubject(claims.sub)
    .setAudience(claims.aud)
    .setIssuedAt()
    .setExpirationTime(`${IDJAG_TTL_SECONDS}s`)
    .setJti(crypto.randomUUID())
    .sign(privateKey);
}
