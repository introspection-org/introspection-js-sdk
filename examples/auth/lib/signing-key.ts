/**
 * An ES256 signing key this app publishes a JWKS for, read from a private JWK
 * in the environment or generated at startup. A generated key changes on every
 * restart, so the Control Plane's cached JWKS goes stale: a deployment sets
 * the variable.
 */
import "server-only";

import {
  type CryptoKey,
  type JWK,
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  importJWK,
} from "jose";

export const SIGNING_ALG = "ES256";

export interface SigningKey {
  privateKey: CryptoKey;
  publicJwk: JWK;
}

async function loadKey(envVar: string): Promise<SigningKey> {
  const configured = process.env[envVar];
  if (configured) {
    const jwk = JSON.parse(configured) as JWK;
    const publicPart: JWK = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
    const kid = jwk.kid ?? (await calculateJwkThumbprint(publicPart));
    return {
      privateKey: (await importJWK(jwk, SIGNING_ALG)) as CryptoKey,
      publicJwk: { ...publicPart, kid, alg: SIGNING_ALG, use: "sig" },
    };
  }
  const { privateKey, publicKey } = await generateKeyPair(SIGNING_ALG, {
    extractable: true,
  });
  const publicJwk = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(publicJwk);
  return {
    privateKey,
    publicJwk: { ...publicJwk, kid, alg: SIGNING_ALG, use: "sig" },
  };
}

/**
 * The key named by `envVar`. Next bundles each route separately, so the key
 * is kept on globalThis to share one between the JWKS route and the signer.
 */
export function signingKey(envVar: string): Promise<SigningKey> {
  const stateKey = Symbol.for(`introspection-example-auth.key.${envVar}`);
  const globalState = globalThis as typeof globalThis & {
    [key: symbol]: Promise<SigningKey> | undefined;
  };
  return (globalState[stateKey] ??= loadKey(envVar));
}
