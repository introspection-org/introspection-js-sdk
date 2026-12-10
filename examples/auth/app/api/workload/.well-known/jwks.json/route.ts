/** The public key the Control Plane verifies this platform's WAGs against. */
import { NextResponse } from "next/server";

import { workloadJwks } from "@/lib/workload";

export async function GET() {
  return NextResponse.json(await workloadJwks());
}
