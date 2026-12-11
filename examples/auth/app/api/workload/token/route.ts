/**
 * This app as a workload platform: sign a Workload Authorization Grant for
 * one of its agents and exchange it at the Control Plane for a
 * project-scoped Data Plane token. No client_id or project is sent: the CP
 * resolves the typed application from `aud`, and the project from the
 * application. The browser gets back what the broker hands it in every mode.
 */
import type { OAuthToken } from "@introspection-sdk/introspection-node";
import { NextResponse } from "next/server";

import { dpUrlOrThrow, resolveRuntimeId } from "@/lib/broker";
import { controlPlaneUrl, wagRuntime } from "@/lib/config";
import { GRANT_TYPE_JWT_BEARER } from "@/lib/wag";
import { signWorkloadGrant } from "@/lib/workload";

interface WorkloadTokenRequest {
  agent?: string;
  scope?: string;
  nickname?: string;
}

export async function POST(request: Request) {
  const clientId = process.env.WAG_CLIENT_ID;
  if (!clientId) {
    return NextResponse.json(
      { error: "Set WAG_CLIENT_ID to the typed application's client_id" },
      { status: 500 },
    );
  }
  let body: WorkloadTokenRequest;
  try {
    body = (await request.json()) as WorkloadTokenRequest;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  try {
    const assertion = await signWorkloadGrant({
      sub: body.agent?.trim() || "agent/demo",
      aud: `${controlPlaneUrl()}/v1/applications/${clientId}`,
      scope: body.scope?.trim() || undefined,
      nickname: body.nickname?.trim() || undefined,
    });
    const response = await fetch(`${controlPlaneUrl()}/v1/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: GRANT_TYPE_JWT_BEARER,
        assertion,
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
      runtime: wagRuntime(),
      runtimeId: await resolveRuntimeId(wagRuntime()),
      dpUrl: dpUrlOrThrow(token),
      scope: token.scope,
      expiresIn: token.expires_in,
    });
  } catch (err) {
    console.error(
      `workload grant failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return NextResponse.json(
      { error: "Could not exchange the workload grant" },
      { status: 502 },
    );
  }
}
