import {
  type CryptoKey,
  type JWK,
  type JWTPayload,
  type KeyObject,
  SignJWT,
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  importPKCS8,
} from "jose";

import {
  isMlDsa,
  ML_DSA,
  requireAlgorithm,
  SIGNING_ALGORITHMS,
  type SigningAlgorithm,
} from "./algorithms.js";
import {
  type RequestToSign,
  type SignatureKey,
  signRequest,
} from "./http-signatures.js";

/** How a server's signing keys are configured. */
export interface SigningKeyOptions {
  /**
   * PKCS#8 PEM of the key it signs with: Ed25519 or ML-DSA-65,
   * read from the PEM. Unset, a fresh key of `signingAlgorithm` per process.
   */
  signingKey?: string;
  /** The algorithm of a fresh key when `signingKey` is unset, and checked against it when set. Default: Ed25519. */
  signingAlgorithm?: SigningAlgorithm;
  /**
   * More PKCS#8 PEMs, published in its JWKS beside the signing key but never
   * signed with: an Ed25519 key beside an ML-DSA one, or a key rotating out.
   * Each one's `kid` is its thumbprint.
   */
  additionalSigningKeys?: readonly string[];
  /** The signing key's `kid`. Default: its RFC 7638 thumbprint. */
  kid?: string;
}

/**
 * An AAuth server's keys: the one it signs tokens and (as `sig=jwks_uri`)
 * requests with, and every key it publishes.
 */
export interface Signer {
  /** The signing key's `kid`. */
  kid: string;
  /** The signing key's algorithm, each token's `alg`. */
  alg: SigningAlgorithm;
  /** Every published key's algorithm, the signing key's first. */
  algorithms: SigningAlgorithm[];
  /** Every key, public, each with `kid`, `alg` and `use: "sig"`. */
  jwks: { keys: JWK[] };
  /** The signing key as a private JWK. */
  privateJwk: JWK;
  /** A JWT of `claims`, typed `typ`; `header` adds header parameters (its `alg` and `kid` are the key's). */
  sign(
    claims: JWTPayload,
    typ: string,
    header?: Record<string, unknown>,
  ): Promise<string>;
  /**
   * The headers that sign `request` (RFC 9421), presented as `signatureKey`:
   * with the signing key when `@hellocoop/httpsig` can sign with it, otherwise
   * with the first additional key it can (see `http-signatures.ts`).
   */
  signRequest(
    request: RequestToSign,
    signatureKey: SignatureKey,
  ): Promise<Headers>;
}

/** One loaded key pair. */
interface Loaded {
  alg: SigningAlgorithm;
  key: CryptoKey | KeyObject;
  privateJwk: JWK;
  publicJwk: JWK;
}

/** The DER of each signing algorithm's OID, as a PKCS#8 key names it. */
const OIDS: (readonly [SigningAlgorithm, readonly number[]])[] = [
  ["Ed25519", [0x06, 0x03, 0x2b, 0x65, 0x70]],
  ...Object.entries(ML_DSA).map(
    ([alg, { oid }]) => [alg as SigningAlgorithm, oid] as const,
  ),
];

/** The algorithm of the key in a PKCS#8 PEM, from the OID in its AlgorithmIdentifier. */
export function pemAlgorithm(pem: string): SigningAlgorithm {
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  let der: Uint8Array;
  try {
    der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  } catch {
    throw new Error("the signing key is not a PEM");
  }
  // The AlgorithmIdentifier follows the version, inside the first few bytes.
  const head = Array.from(der.subarray(0, 32));
  for (const [alg, oid] of OIDS)
    if (head.some((_, i) => oid.every((byte, j) => head[i + j] === byte)))
      return alg;
  throw new Error(
    `the signing key is none of ${SIGNING_ALGORITHMS.join(", ")} (PKCS#8 PEM)`,
  );
}

/** The key in a PKCS#8 PEM, or a fresh one of `alg`; `kid` is set by the caller. */
async function loadKey(
  pem: string | undefined,
  wanted?: SigningAlgorithm,
): Promise<Loaded> {
  const alg = pem ? pemAlgorithm(pem) : (wanted ?? "Ed25519");
  if (wanted && alg !== wanted)
    throw new Error(`the signing key is ${alg}, not ${wanted}`);
  await requireAlgorithm(alg);
  const key = pem
    ? await importPKCS8(pem, alg, { extractable: true })
    : (await generateKeyPair(alg, { extractable: true })).privateKey;
  const privateJwk = { ...(await exportJWK(key)), alg };
  // An AKP key's public members are `kty`, `alg` and `pub` (RFC 9964).
  const publicJwk: JWK = isMlDsa(alg)
    ? { kty: "AKP", alg, pub: privateJwk.pub }
    : { ...privateJwk };
  delete publicJwk.d;
  return { alg, key, privateJwk, publicJwk };
}

/** `key` with its `kid`: the one given, or its thumbprint. */
async function identified(loaded: Loaded, kid?: string) {
  const id = kid ?? (await calculateJwkThumbprint(loaded.publicJwk));
  return {
    ...loaded,
    kid: id,
    privateJwk: { ...loaded.privateJwk, kid: id },
    publicJwk: { ...loaded.publicJwk, kid: id, use: "sig" },
  };
}

/**
 * A server's keys: the signing key (a PKCS#8 PEM, or a fresh key) and any
 * additional keys it publishes. Its `kid` is its thumbprint unless given.
 * `loadSigner(pem, kid)` loads one key, as before.
 */
export async function loadSigner(
  options?: string | SigningKeyOptions,
  kid?: string,
): Promise<Signer> {
  const config: SigningKeyOptions =
    typeof options === "object"
      ? options
      : { ...(options ? { signingKey: options } : {}), kid };
  const signing = await identified(
    await loadKey(config.signingKey, config.signingAlgorithm),
    config.kid,
  );
  const others = await Promise.all(
    (config.additionalSigningKeys ?? []).map(async (pem) =>
      identified(await loadKey(pem)),
    ),
  );
  const keys = [signing, ...others];
  if (new Set(keys.map((k) => k.kid)).size !== keys.length)
    throw new Error("two signing keys share a kid");
  return {
    kid: signing.kid,
    alg: signing.alg,
    algorithms: [...new Set(keys.map((k) => k.alg))],
    jwks: { keys: keys.map((k) => k.publicJwk) },
    privateJwk: signing.privateJwk,
    sign: (claims, typ, header = {}) =>
      new SignJWT(claims)
        .setProtectedHeader({
          ...header,
          alg: signing.alg,
          typ,
          kid: signing.kid,
        })
        .sign(signing.key),
    signRequest: (request, signatureKey) =>
      signRequest(request, keys, signatureKey),
  };
}
