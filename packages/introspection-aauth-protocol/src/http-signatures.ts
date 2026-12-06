/**
 * RFC 9421 request signing, through `@hellocoop/httpsig`.
 *
 * RFC 9421 §3.3.7 lets a signature use any JWS algorithm, named by the key,
 * so an ML-DSA-65 key (RFC 9964) signs requests as an Ed25519 one does. Whether
 * it can depends on the `@hellocoop/httpsig` installed: a release that
 * implements ML-DSA exports `availableAlgorithms()` and lists it there; an
 * earlier one declines every ML-DSA key. A server's signing key signs its
 * requests when httpsig can sign with it; otherwise the first of its other
 * keys that httpsig can sign with does (an Ed25519 key published beside an
 * ML-DSA one), and with neither, signing fails with a clear error.
 */
import * as httpsig from "@hellocoop/httpsig";
import type { CryptoKey, JWK, KeyObject } from "jose";

import { httpsigImplements, type SigningAlgorithm } from "./algorithms.js";

/** A request to sign: the URL it is addressed to, and its method, headers and body. */
export interface RequestToSign {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  /** A body, covered by `content-digest` and `content-type`. */
  body?: string;
}

/** How the request presents its key: as the server's (`jwks_uri`) or in a token (`jwt`). */
export type SignatureKey =
  { type: "jwks_uri"; id: string; dwk: string } | { type: "jwt"; jwt: string };

/** A key pair, as `loadSigner` holds it. */
export interface SigningKey {
  kid: string;
  alg: SigningAlgorithm;
  key: CryptoKey | KeyObject;
  privateJwk: JWK;
  publicJwk: JWK;
}

/** The first of `keys` httpsig can sign with, the signing key first. */
async function requestKey(keys: readonly SigningKey[]): Promise<SigningKey> {
  for (const key of keys) if (await httpsigImplements(key.alg)) return key;
  throw new Error(
    `@hellocoop/httpsig cannot sign requests with ${keys.map((k) => k.alg).join(" or ")}: ` +
      "install a release that implements ML-DSA, or publish an Ed25519 key beside it (additionalSigningKeys)",
  );
}

/**
 * The headers that sign `request` (RFC 9421) with the first of `keys` that
 * `@hellocoop/httpsig` can sign with, presented as `signatureKey`.
 */
export async function signRequest(
  request: RequestToSign,
  keys: readonly SigningKey[],
  signatureKey: SignatureKey,
): Promise<Headers> {
  const signing = await requestKey(keys);
  const { headers } = await httpsig.fetch(request.url, {
    method: request.method ?? "GET",
    ...(request.body === undefined
      ? {}
      : {
          body: request.body,
          headers: request.headers ?? {},
          contentDigest: "require" as const,
        }),
    signingKey: signing.privateJwk as JsonWebKey,
    signatureKey:
      signatureKey.type === "jwt"
        ? signatureKey
        : { ...signatureKey, kid: signing.kid },
    dryRun: true,
  });
  return headers;
}
