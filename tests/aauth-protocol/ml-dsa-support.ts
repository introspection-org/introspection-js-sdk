/**
 * ML-DSA in the AAuth tests: whether this runtime's WebCrypto has ML-DSA-65
 * (Node.js 24.7 or later), and keys to test with. Suites that need it run
 * only where it is; CI's Node 22 runs the ones that check it is refused.
 */
import { generateKeyPairSync } from "node:crypto";

import { accepting, mlDsaSupported } from "@introspection-sdk/aauth-protocol";

/** Whether this runtime signs and verifies ML-DSA-65. */
export const supported = await mlDsaSupported("ML-DSA-65");

/** The request signature algorithms a server accepts by default here (its `accept_signature_algs`). */
export const acceptedHttp = async () => (await accepting()).http;

/** A fresh PKCS#8 PEM: ML-DSA-65 or Ed25519. */
export const pem = (type: "ml-dsa-65" | "ed25519"): string =>
  generateKeyPairSync(type as "ed25519")
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
