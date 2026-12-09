# @introspection-sdk/aauth-protocol

The plumbing the AAuth packages here share ([draft-hardt-oauth-aauth-protocol](https://github.com/dickhardt/AAuth) `-11`), so a resource, a Person Server and an Access Server each depend on it and on nothing else of ours:

| Export                                                                                                                                                                  | What it is                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `AAuthError`, `problem`                                                                                                                                                 | An AAuth error and its `application/problem+json` response                                                                   |
| `InvalidRequest`, `InvalidToken`, `InvalidCode`, `Expired`, `NotFound`, `MissionNotFound`, `MissionTerminated`, `AccessDenied`, `Denied`, `ServerError`, `Unauthorized` | One error class per AAuth code, each an `AAuthError`; `Unauthorized.signature(code, detail)` adds `Signature-Error`          |
| `AAuthServer`                                                                                                                                                           | The base both servers extend: issuer and key, its `/.well-known/` metadata and keys, `route` under a base path, and `handle` |
| `loadSigner`, `Signer`                                                                                                                                                  | The server's signing keys (Ed25519 or ML-DSA-65): its JWKS, `kid`, JWT signing and `signRequest`                             |
| `verifySignature`                                                                                                                                                       | A request's RFC 9421 signature, verified as it was addressed                                                                 |
| `verifyAAuthToken`                                                                                                                                                      | An AAuth token checked as `@aauth/resource`'s `verifyToken` checks it, also when its `cnf` key is ML-DSA-65                  |
| `accepting`, `DEFAULT_ALGORITHMS`, `SIGNING_ALGORITHMS`, `mlDsaSupported`, `httpsigImplements`                                                                          | Which algorithms a server accepts, and whether this runtime and `@hellocoop/httpsig` can sign and verify each                |
| `pendingResponse`, `requirementName`, `retryAfter`                                                                                                                      | The `202` an agent or Person Server polls, and reading one's `AAuth-Requirement` and `Retry-After`                           |
| `onOrigin`                                                                                                                                                              | Whether a URL is on an issuer's https origin, with no credentials                                                            |
| `readProposalSummary`                                                                                                                                                   | An R3 proposal's summary, fetched signed and checked against its `s256`, traced as `aauth.r3.read`                           |
| `AAuthLogger`                                                                                                                                                           | Where a server writes its decision records: a fixed message and identifier fields, never a token. Unset, nothing is written. |

The primitives come from [`@hellocoop/httpsig`](https://www.npmjs.com/package/@hellocoop/httpsig), [`@aauth/resource`](https://www.npmjs.com/package/@aauth/resource) and [`jose`](https://www.npmjs.com/package/jose); this package is the thin layer over them that the servers would otherwise each carry.

| Package                                                                          | Depends on this for              |
| -------------------------------------------------------------------------------- | -------------------------------- |
| [`@introspection-sdk/aauth-resource`](../introspection-aauth-resource)           | errors, signing keys, algorithms |
| [`@introspection-sdk/aauth-person-server`](../introspection-aauth-person-server) | all of it                        |
| [`@introspection-sdk/aauth-access-server`](../introspection-aauth-access-server) | all of it                        |

## Signing algorithms

Ed25519 is the default and needs nothing configured. ML-DSA-65 (FIPS 204, as a JOSE algorithm per [RFC 9964](https://www.rfc-editor.org/rfc/rfc9964)) is the one post-quantum algorithm supported for now; ML-DSA-44 and ML-DSA-87 are not.

- **Keys.** `signingKey` is a PKCS#8 PEM, Ed25519 or ML-DSA-65, its algorithm read from the key; `signingAlgorithm` names the algorithm a fresh key is made with, or checks the PEM's. `additionalSigningKeys` are more PEMs, published but not used to sign tokens. An ML-DSA-65 key is published as `{"kty":"AKP","alg":"ML-DSA-65","pub","kid","use":"sig"}`, its `kid` the RFC 7638 thumbprint over `alg`, `kty` and `pub` (RFC 9964 §6); `priv` is never published.
- **Verifying.** A server accepts `jwtAlgorithms` for tokens and `httpSignatureAlgorithms` for request signatures, each by default Ed25519, ES256 and ML-DSA-65, minus what this runtime cannot verify. The algorithm is the key's: a token's `alg` must equal its key's `alg`, and an `AKP` key verifies only its own `alg`, both ways; `none`, `EdDSA` and symmetric algorithms are refused. Its metadata publishes `accept_signature_algs` (`-11` §11.2), and a request signed with an algorithm it does not accept is refused with `401 unsupported_algorithm` and an `Accept-Signature-Alg` header.
- **Request signatures.** RFC 9421 §3.3.7 lets a signature use any JWS algorithm, named by the key, never by an `alg` signature parameter. Requests are signed and verified through `@hellocoop/httpsig` 2.8.0 or later, which implements ML-DSA, and a server signs its requests with its signing key.
- **Runtime.** ML-DSA needs a WebCrypto that implements it: Node.js 24.7 or later (it prints an `ExperimentalWarning` on first use), with `jose` 6.1 or later. On Node.js 22 an ML-DSA-65 key is refused with an error that says so, and the defaults leave ML-DSA-65 out; Ed25519 works as before.

It mirrors the Rust [`aauth-protocol`](https://crates.io/crates/aauth-protocol) crate and the Python `introspection_aauth.protocol` module where they overlap.
