/** Plumbing every AAuth server here shares: discovery, routing, signatures and errors. */
import {
  isInnerList,
  parseDictionary,
  type SignatureAlgorithm,
  type SignatureErrorCode,
  type VerificationResult,
  verify,
} from "@hellocoop/httpsig";
import type { JWK } from "jose";

import {
  type Accepted,
  ACCEPTED_EVERYWHERE,
  DEFAULT_ALGORITHMS,
} from "./algorithms.js";
import { AAuthError, problem, Unauthorized } from "./errors.js";
import type { Signer } from "./signer.js";
import { trimIdentifier } from "./tokens.js";

/** The components the signature labelled `label` covers, as its `Signature-Input` lists them. */
function coveredComponents(headers: Headers, label: string): string[] {
  try {
    const member = parseDictionary(headers.get("signature-input") ?? "").get(
      label,
    );
    if (!member || !isInnerList(member)) return [];
    return member[0].map(([value]) => String(value));
  } catch {
    return [];
  }
}

/**
 * Verify a request's RFC 9421 signature as it was addressed: `authority` and
 * `path`, whatever routed it here. A body must be covered by `content-digest`
 * and `content-type`, as the profile requires of a request to a Person Server
 * or Access Server (#covered-components). The key's algorithm must be one of
 * `accepted` (default `DEFAULT_ALGORITHMS`); a refusal names them in
 * `Accept-Signature-Alg`.
 */
export async function verifySignature(
  request: Request,
  body: string | undefined,
  authority: string,
  path: string,
  accepted: readonly string[] = DEFAULT_ALGORITHMS,
): Promise<VerificationResult> {
  const refuse = (code: SignatureErrorCode, detail: string) =>
    Unauthorized.signature(code, detail, accepted);
  const signed = await verify(
    {
      method: request.method,
      authority,
      path,
      headers: request.headers,
      ...(body ? { body } : {}),
    },
    {
      requireContentDigest: true,
      supportedAlgorithms: [...accepted] as SignatureAlgorithm[],
    },
  );
  if (!signed.verified)
    throw refuse(
      signed.signatureError?.error ?? "invalid_signature",
      signed.error ?? "signature does not verify",
    );
  if (body) {
    const covered = coveredComponents(request.headers, signed.label);
    if (
      !covered.includes("content-type") ||
      !covered.includes("content-digest")
    )
      throw refuse(
        "invalid_signature",
        "a body is signed with content-type and content-digest",
      );
  }
  return signed;
}

/** `/.well-known/{dwk}` and `/.well-known/jwks.json`; undefined for any other request. */
export function discovery(
  request: Request,
  pathname: string,
  dwk: string,
  metadata: () => Record<string, unknown>,
  jwks: { keys: JWK[] },
): Response | undefined {
  if (request.method !== "GET") return undefined;
  if (pathname === `/.well-known/${dwk}`) return Response.json(metadata());
  if (pathname === "/.well-known/jwks.json") return Response.json(jwks);
  return undefined;
}

/** The route a path names under `base`; undefined when it is not under it. */
export const beneath = (pathname: string, base: string) =>
  !base || pathname.startsWith(`${base}/`)
    ? pathname.slice(base.length)
    : undefined;

/** Answer `route`'s response, an AAuth error as its problem, nothing as a 404, and anything else as a 500. */
export async function answer(
  route: () => Promise<Response | undefined>,
): Promise<Response> {
  try {
    return (await route()) ?? problem(404, "not_found");
  } catch (err) {
    if (err instanceof AAuthError)
      return problem(err.status, err.error, err.message, err.headers);
    return problem(500, "server_error", (err as Error).message);
  }
}

/**
 * What every AAuth server here is: an issuer with a signing key, publishing
 * its metadata and keys under `/.well-known/`, and answering its routes with
 * AAuth errors as problem responses.
 */
export abstract class AAuthServer {
  readonly issuer: string;
  /** Where its routes live under the issuer, e.g. `/ps`; empty for the root. */
  protected readonly base: string;
  private readonly naming: { name?: string; description?: string };

  protected constructor(
    /** Its issuer, base path and display name, as configured; trimmed here. */
    options: {
      issuer: string;
      basePath?: string;
      name?: string;
      description?: string;
    },
    protected readonly signer: Signer,
    /** The well-known document its metadata is served as. */
    private readonly dwk: string,
    /** The algorithms it accepts on tokens and on request signatures. */
    protected readonly accepted: Accepted = ACCEPTED_EVERYWHERE,
  ) {
    this.issuer = trimIdentifier(options.issuer);
    this.base = trimIdentifier(options.basePath ?? "");
    this.naming = options;
  }

  abstract metadata(): Record<string, unknown>;

  /** The request its route `path` (under its base) names; undefined for one it does not serve. */
  protected abstract serve(
    request: Request,
    path: string | undefined,
  ): Promise<Response | undefined>;

  jwks(): { keys: JWK[] } {
    return this.signer.jwks;
  }

  /**
   * Answer any request this server serves; undefined for one it does not.
   * `pathname` is the path the request addressed, when a framework rewrote `request.url`.
   */
  async route(
    request: Request,
    pathname = new URL(request.url).pathname,
  ): Promise<Response | undefined> {
    return (
      discovery(
        request,
        pathname,
        this.dwk,
        () => this.metadata(),
        this.signer.jwks,
      ) ?? this.serve(request, beneath(pathname, this.base))
    );
  }

  /** Like `route`, with AAuth errors answered as problem responses and anything else a 404. */
  handle(request: Request, pathname?: string): Promise<Response> {
    return answer(() => this.route(request, pathname));
  }

  /**
   * What every server's metadata carries: its issuer, name, description and
   * keys, and `accept_signature_algs` (draft -11 #metadata-documents): the
   * algorithms its verifier accepts, as its `Accept-Signature-Alg` names them.
   */
  protected commonMetadata() {
    const { name, description } = this.naming;
    return {
      issuer: this.issuer,
      ...(name ? { name } : {}),
      ...(description ? { description } : {}),
      jwks_uri: `${this.issuer}/.well-known/jwks.json`,
      accept_signature_algs: this.accepted.http,
    };
  }
}
