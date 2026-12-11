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
 * The resource an ID-JAG must name as its `aud`: the Control Plane's MCP
 * resource id, read from its RFC 9728 metadata unless IDJAG_RESOURCE pins it.
 * Null when the Control Plane serves none, which means its inbound ID-JAG
 * grant is switched off.
 */
export async function introspectionResource(): Promise<string | null> {
  if (process.env.IDJAG_RESOURCE) return process.env.IDJAG_RESOURCE;
  const response = await fetch(
    `${controlPlaneUrl()}/.well-known/oauth-protected-resource`,
    { cache: "no-store" },
  );
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(
      `CP resource metadata returned ${response.status}: ${await response.text()}`,
    );
  }
  const { resource } = (await response.json()) as { resource?: string };
  return resource ?? null;
}

export interface IdJagClaims {
  /** The person, as this IdP knows them. */
  sub: string;
  /** The Control Plane's MCP resource id. */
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
