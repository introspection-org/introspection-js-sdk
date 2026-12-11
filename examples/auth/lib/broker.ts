/**
 * Server-side helpers every session route shares: resolving the runtime and
 * reading the Data Plane URL off a Control Plane token response.
 */
import "server-only";

import {
  IntrospectionClient,
  serviceAccountToken,
  type OAuthToken,
} from "@introspection-sdk/introspection-node";

import {
  controlPlaneUrl,
  project,
  runtime,
  serviceAccountCreds,
} from "@/lib/config";

/**
 * Resolve the configured runtime slug to its current id. Runtime resolution is
 * a Control Plane call, so it always uses the service-account (machine)
 * credential server-side — never the end-user/customer token (the member_type
 * wall keeps those off CP routes) and never the browser. The id changes when
 * the runtime is re-deployed, so it is resolved fresh on every session.
 */
export async function resolveRuntimeId(
  slug: string = runtime(),
): Promise<string> {
  const { clientId, clientSecret } = serviceAccountCreds();
  const { access_token } = await serviceAccountToken({
    clientId,
    clientSecret,
    project: project(),
    baseApiUrl: controlPlaneUrl(),
  });
  const cp = new IntrospectionClient({
    token: access_token,
    advanced: { baseApiUrl: controlPlaneUrl() },
  });
  return (await cp.runtimes.resolve(slug)).id;
}

/** The CP resolves the project's DP URL onto the token response (like the CLI login). */
export function dpUrlOrThrow(token: OAuthToken): string {
  if (!token.dp_url) {
    throw new Error("CP did not resolve a Data Plane URL for this project");
  }
  return token.dp_url;
}
