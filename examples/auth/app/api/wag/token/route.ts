/**
 * The partner's WAG token endpoint: the platform presents a Workload
 * Authorization Grant it signed for one of its runtimes (RFC 7523 jwt-bearer)
 * and receives an access token for /api/mcp. The WAG's `sub`
 * (`runtime/<id>`) is opaque and need not be known in advance.
 */
import { NextResponse } from "next/server";

import {
  GRANT_TYPE_JWT_BEARER,
  MCP_SERVER_URL,
  WagTokenError,
  grantedScope,
  issueAccessToken,
  verifyWag,
} from "@/lib/wag";

function tokenError(error: string, description: string) {
  return NextResponse.json(
    { error, error_description: description },
    { status: 400, headers: { "cache-control": "no-store" } },
  );
}

export async function POST(request: Request) {
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await request.text());
  } catch {
    return tokenError(
      "invalid_request",
      "The body must be application/x-www-form-urlencoded; the platform must send a form.",
    );
  }

  if (form.get("grant_type") !== GRANT_TYPE_JWT_BEARER) {
    return tokenError(
      "unsupported_grant_type",
      `Only ${GRANT_TYPE_JWT_BEARER} is supported; the platform must exchange a WAG.`,
    );
  }
  const assertion = form.get("assertion");
  if (!assertion) {
    return tokenError(
      "invalid_request",
      "The assertion parameter is missing; the platform must send its WAG.",
    );
  }
  const resource = form.get("resource");
  if (resource && resource !== MCP_SERVER_URL) {
    return tokenError(
      "invalid_target",
      `This server issues tokens only for ${MCP_SERVER_URL}; the platform's connector must name that resource.`,
    );
  }

  try {
    const wag = await verifyWag(assertion);
    const scope = grantedScope(wag, form.get("scope") ?? undefined);
    if (scope.length === 0) {
      return tokenError(
        "invalid_scope",
        "None of the requested scopes is granted here; the platform's connector must request a scope this server grants (WAG_ALLOWED_SCOPES).",
      );
    }
    return NextResponse.json(await issueAccessToken(wag, scope), {
      headers: { "cache-control": "no-store" },
    });
  } catch (err) {
    if (err instanceof WagTokenError) {
      return tokenError(err.error, err.description);
    }
    throw err;
  }
}
