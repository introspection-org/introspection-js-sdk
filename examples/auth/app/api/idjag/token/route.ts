/**
 * This app as an enterprise IdP: sign an ID-JAG for one of its people and
 * exchange it at the Control Plane (RFC 7523 jwt-bearer) for a project-scoped
 * Data Plane token for that person, a `customer` member. No client secret is
 * sent: trust rests on the IdP registered on the `jwks` application.
 */
import type { OAuthToken } from "@introspection-sdk/introspection-node";
import { NextResponse } from "next/server";

import { dpUrlOrThrow, resolveRuntimeId } from "@/lib/broker";
import { controlPlaneUrl, project, runtime } from "@/lib/config";
import { introspectionResource, signIdJag } from "@/lib/idjag";
import { GRANT_TYPE_JWT_BEARER } from "@/lib/wag";

interface IdJagTokenRequest {
  user?: string;
  email?: string;
  scope?: string;
}

export async function POST(request: Request) {
  const clientId = process.env.IDJAG_CLIENT_ID;
  if (!clientId) {
    return NextResponse.json(
      { error: "Set IDJAG_CLIENT_ID to the jwks application's client_id" },
      { status: 500 },
    );
  }
  let body: IdJagTokenRequest;
  try {
    body = (await request.json()) as IdJagTokenRequest;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  try {
    const resource = await introspectionResource();
    if (!resource) {
      return NextResponse.json(
        {
          error:
            "This Control Plane serves no MCP resource, so its ID-JAG grant is off: its operator must set MCP_RESOURCE_ID",
        },
        { status: 501 },
      );
    }
    const assertion = await signIdJag({
      sub: body.user?.trim() || "alice",
      aud: resource,
      clientId,
      scope: body.scope?.trim() || undefined,
      email: body.email?.trim() || undefined,
    });
    const response = await fetch(`${controlPlaneUrl()}/v1/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: GRANT_TYPE_JWT_BEARER,
        assertion,
        client_id: clientId,
        project: project(),
        resource,
      }),
      cache: "no-store",
    });
    if (!response.ok) {
      throw new Error(
        `CP token endpoint returned ${response.status}: ${await response.text()}`,
      );
    }
    const token = (await response.json()) as OAuthToken;
    return NextResponse.json({
      token: token.access_token,
      runtime: runtime(),
      runtimeId: await resolveRuntimeId(),
      dpUrl: dpUrlOrThrow(token),
      scope: token.scope,
      expiresIn: token.expires_in,
    });
  } catch (err) {
    console.error(
      `ID-JAG exchange failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return NextResponse.json(
      { error: "Could not exchange the ID-JAG" },
      { status: 502 },
    );
  }
}
