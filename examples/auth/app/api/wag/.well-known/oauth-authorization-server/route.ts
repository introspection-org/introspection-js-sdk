/**
 * RFC 8414 metadata for the partner's WAG authorization server. The platform
 * refuses the exchange unless `issuer` equals the URL its connector was
 * configured with, exactly.
 */
import { NextResponse } from "next/server";

import {
  GRANT_PROFILE_WAG,
  GRANT_TYPE_JWT_BEARER,
  WAG_AS_ISSUER,
} from "@/lib/wag";

export function GET() {
  return NextResponse.json({
    issuer: WAG_AS_ISSUER,
    token_endpoint: `${WAG_AS_ISSUER}/token`,
    grant_types_supported: [GRANT_TYPE_JWT_BEARER],
    authorization_grant_profiles_supported: [GRANT_PROFILE_WAG],
  });
}
