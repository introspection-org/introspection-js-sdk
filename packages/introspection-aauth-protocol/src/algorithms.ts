/**
 * The signature algorithms the AAuth servers here sign and verify with: JOSE
 * identifiers, fully specified (RFC 9864), as draft -11 #signature-algorithms
 * requires. ML-DSA (FIPS 204, JOSE per RFC 9964) is optional: a key's `alg`
 * names its parameter set, and it needs a runtime whose WebCrypto implements
 * it (Node.js 24.7 or later). Only ML-DSA-65 is supported for now.
 */
import * as httpsig from "@hellocoop/httpsig";

/**
 * The ML-DSA parameter sets supported, each an AKP key whose `alg` names it
 * (RFC 9964), with the DER of its OID as a PKCS#8 key names it. Only
 * ML-DSA-65 for now; another parameter set is one entry here (and its tests).
 */
export const ML_DSA = {
  "ML-DSA-65": {
    oid: [0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x12],
  },
} as const satisfies Record<`ML-DSA-${number}`, { oid: readonly number[] }>;

/** A supported ML-DSA parameter set. */
export type MlDsaAlgorithm = keyof typeof ML_DSA;

/** An algorithm a server here can sign with. Ed25519 is the default. */
export type SigningAlgorithm = "Ed25519" | MlDsaAlgorithm;

const ML_DSA_ALGORITHMS = Object.keys(ML_DSA) as MlDsaAlgorithm[];

export const SIGNING_ALGORITHMS: readonly SigningAlgorithm[] = [
  "Ed25519",
  ...ML_DSA_ALGORITHMS,
];

/**
 * What a verifier here accepts unless configured otherwise, for tokens and
 * for HTTP message signatures alike: Ed25519, ES256 (which a party whose keys
 * are P-256 signs with, #signature-algorithms) and the ML-DSA parameter sets
 * in `ML_DSA`. Never `none`, an `HS*` algorithm or the polymorphic `EdDSA`.
 */
export const DEFAULT_ALGORITHMS: readonly string[] = [
  "Ed25519",
  "ES256",
  ...ML_DSA_ALGORITHMS,
];

/** The algorithms a verifier here can be configured to accept. */
const VERIFIABLE = new Set(DEFAULT_ALGORITHMS);

/** Which algorithms a server verifies with: one list for JWTs, one for RFC 9421 signatures. */
export interface AlgorithmOptions {
  /** The JWS algorithms a token it verifies may be signed with. Default: `DEFAULT_ALGORITHMS`. */
  jwtAlgorithms?: readonly string[];
  /** The algorithms an HTTP message signature it verifies may use. Default: `DEFAULT_ALGORITHMS`. */
  httpSignatureAlgorithms?: readonly string[];
}

/** The algorithms a server accepts, once each list is checked. */
export interface Accepted {
  jwt: string[];
  http: string[];
}

export const isMlDsa = (alg: unknown): alg is MlDsaAlgorithm =>
  typeof alg === "string" && Object.hasOwn(ML_DSA, alg);

/** A configured list of accepted algorithms, or the default; refuses an empty list and any algorithm not in `DEFAULT_ALGORITHMS`. */
export function acceptedAlgorithms(configured?: readonly string[]): string[] {
  if (configured === undefined) return [...DEFAULT_ALGORITHMS];
  const unknown = configured.filter((alg) => !VERIFIABLE.has(alg));
  if (unknown.length)
    throw new Error(
      `cannot accept ${unknown.join(", ")}: choose from ${DEFAULT_ALGORITHMS.join(", ")}`,
    );
  if (!configured.length) throw new Error("accept at least one algorithm");
  return [...new Set(configured)];
}

/**
 * The algorithms a configured list names that this runtime can verify, with
 * `can` (the HTTP signature list also needs `@hellocoop/httpsig` to). Left to
 * its default, an ML-DSA parameter set this runtime lacks is left out; named
 * explicitly, it is an error.
 */
async function usable(
  configured: readonly string[] | undefined,
  can: (alg: string) => Promise<boolean> = async () => true,
): Promise<string[]> {
  const listed = acceptedAlgorithms(configured);
  const kept: string[] = [];
  for (const alg of listed) {
    if (isMlDsa(alg) && !(await mlDsaSupported(alg))) {
      if (configured) await requireAlgorithm(alg);
      continue;
    }
    if (!(await can(alg))) {
      if (configured)
        throw new Error(
          `the installed @hellocoop/httpsig cannot verify ${alg} request signatures; install a release that implements ML-DSA`,
        );
      continue;
    }
    kept.push(alg);
  }
  return kept;
}

/** Both lists a server accepts, from its options, as this runtime can verify them. */
export const accepting = async (
  options: AlgorithmOptions = {},
): Promise<Accepted> => ({
  jwt: await usable(options.jwtAlgorithms),
  http: await usable(options.httpSignatureAlgorithms, httpsigImplements),
});

/** What a server accepts when it names nothing, on any runtime. */
export const ACCEPTED_EVERYWHERE: Accepted = {
  jwt: ["Ed25519", "ES256"],
  http: ["Ed25519", "ES256"],
};

const supported = new Map<MlDsaAlgorithm, Promise<boolean>>();

/** Whether this runtime's WebCrypto implements `alg`; asked once per process. */
export function mlDsaSupported(alg: MlDsaAlgorithm): Promise<boolean> {
  let answer = supported.get(alg);
  if (!answer) {
    answer = crypto.subtle
      .generateKey({ name: alg }, false, ["sign", "verify"])
      .then(
        () => true,
        () => false,
      );
    supported.set(alg, answer);
  }
  return answer;
}

/** Throw a clear error when this runtime cannot sign or verify with `alg`. */
export async function requireAlgorithm(alg: SigningAlgorithm): Promise<void> {
  if (!isMlDsa(alg) || (await mlDsaSupported(alg))) return;
  const node = (globalThis as { process?: { versions?: { node?: string } } })
    .process?.versions?.node;
  throw new Error(
    `${alg} needs a WebCrypto that implements ML-DSA (Node.js 24.7 or later); ` +
      `this runtime${node ? `, Node.js ${node},` : ""} has none. Use an Ed25519 key here.`,
  );
}

const implemented = new Map<string, Promise<boolean>>();

/**
 * Whether the installed `@hellocoop/httpsig` signs and verifies `alg` in this
 * runtime. Ed25519 and ES256 always; an ML-DSA parameter set only where it
 * exports `availableAlgorithms()` and lists it.
 */
export function httpsigImplements(alg: string): Promise<boolean> {
  if (!isMlDsa(alg)) return Promise.resolve(true);
  let answer = implemented.get(alg);
  if (!answer) {
    const { availableAlgorithms } = httpsig as {
      availableAlgorithms?: () => Promise<string[]>;
    };
    answer = availableAlgorithms
      ? availableAlgorithms().then(
          (algs) => algs.includes(alg),
          () => false,
        )
      : Promise.resolve(false);
    implemented.set(alg, answer);
  }
  return answer;
}
