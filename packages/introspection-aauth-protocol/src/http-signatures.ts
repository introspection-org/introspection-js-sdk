/**
 * RFC 9421 request signing, through `@hellocoop/httpsig`.
 *
 * RFC 9421 §3.3.7 lets a signature use any JWS algorithm, named by the key,
 * so an ML-DSA-65 key (RFC 9964) signs requests as an Ed25519 one does. A
 * server's requests are signed with its signing key, which `loadSigner` has
 * already checked this runtime can use.
 */
import * as httpsig from "@hellocoop/httpsig";
import type { CryptoKey, JWK, KeyObject } from "jose";

import type { SigningAlgorithm } from "./algorithms.js";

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

/**
 * The headers that sign `request` (RFC 9421) with the first of `keys`, the
 * signing key, presented as `signatureKey`.
 */
export async function signRequest(
  request: RequestToSign,
  keys: readonly SigningKey[],
  signatureKey: SignatureKey,
): Promise<Headers> {
  const signing = keys[0];
  if (!signing) throw new Error("no key to sign the request with");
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
