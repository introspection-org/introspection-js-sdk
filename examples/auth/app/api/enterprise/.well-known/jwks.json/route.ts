/** The public key the Control Plane verifies this IdP's ID-JAGs against. */
import { NextResponse } from "next/server";

import { enterpriseJwks } from "@/lib/idjag";

export async function GET() {
  return NextResponse.json(await enterpriseJwks());
}
