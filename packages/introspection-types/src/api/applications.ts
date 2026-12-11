import type { CursorParams, Environment, IsoDate, Uuid } from "./common.js";
import type { ProjectRef } from "./projects.js";

export type ApplicationType = "native" | "spa" | "jwks" | "service_account";

export type ApplicationGrant =
  | "authorization_code"
  | "refresh_token"
  | "client_credentials"
  | "device_code"
  | "email_code";

/**
 * How an Application's identity assertions are shaped. `"typed"` is a
 * one-way opt-in; `null` is untyped (legacy).
 */
export type AssertionProfile = "typed";

/**
 * The algorithm an assertion is signed with, shared by an Application's
 * signing keys and a connector's `assertion_algorithm`.
 */
export type AssertionAlgorithm = "ES256" | "ES384" | "ES512" | "ML-DSA-65";

/** An OAuth client registered in a project (`/v1/applications`, Control Plane). */
export interface Application {
  id: Uuid;
  org_id: Uuid;
  project_id: Uuid;
  created_at: IsoDate;
  updated_at: IsoDate;
  name: string;
  application_type: ApplicationType;
  environment: Environment;
  redirect_uris: string[];
  allowed_origins: string[];
  allowed_scopes: string[];
  client_id: string;
  agent_member_id?: Uuid | null;
  allowed_grants: ApplicationGrant[];
  last_used_at?: IsoDate | null;
  revoked_at?: IsoDate | null;
  created_by_member_id: Uuid;
  /** `null` (or absent, on an older server) means untyped. */
  assertion_profile?: AssertionProfile | null;
}

/** `GET /v1/applications` filters. */
export interface ApplicationListParams extends CursorParams {
  project?: ProjectRef;
}

/** `POST /v1/applications` body. */
export interface ApplicationCreateParams {
  name: string;
  application_type: ApplicationType;
  environment?: Environment;
  redirect_uris?: string[];
  allowed_origins?: string[];
  allowed_scopes?: string[];
  agent_member_id?: Uuid;
}

/** `PATCH /v1/applications/{id}` body. A list replaces the whole value. */
export interface ApplicationUpdateParams {
  name?: string;
  redirect_uris?: string[];
  allowed_origins?: string[];
  allowed_scopes?: string[];
  agent_member_id?: Uuid;
  /** One-way opt-in: once `"typed"`, it cannot be unset. */
  assertion_profile?: AssertionProfile;
}

export type ApplicationIdpProvider =
  "auth0" | "okta" | "supabase" | "neon" | "generic" | "zitadel";

/**
 * What an IdP's tokens are accepted for: `"wag"` presents them as a
 * Workload Authorization Grant; `null` is end-user federation.
 */
export type ApplicationIdpGrantProfile = "wag";

export type ApplicationIdpStatus = "pending" | "active" | "failed";

/**
 * An identity provider brokered into an Application, whose users sign in as
 * customer members.
 */
export interface ApplicationIdp {
  id: Uuid;
  org_id: Uuid;
  application_id: Uuid;
  created_at: IsoDate;
  updated_at: IsoDate;
  idp_provider: ApplicationIdpProvider;
  issuer: string;
  client_id: string;
  scopes: string[];
  external_org_id?: string | null;
  external_idp_id?: string | null;
  audience_client_id?: string | null;
  status: ApplicationIdpStatus;
  error_message?: string | null;
  disabled_at?: IsoDate | null;
  client_secret?: string | null;
  is_active: boolean;
  /** `null` (or absent, on an older server) means end-user federation. */
  grant_profile?: ApplicationIdpGrantProfile | null;
  /** The token claim naming the tenant. */
  tenant_claim?: string | null;
  /** The value `tenant_claim` must carry. */
  tenant_value?: string | null;
  /** Claims a token must carry, each with its exact value. */
  required_claims?: Record<string, string> | null;
}

/** `POST /v1/applications/{id}/idps` body. */
export interface ApplicationIdpCreateParams {
  /** Defaults to `generic`. */
  idp_provider?: ApplicationIdpProvider;
  issuer?: string;
  client_id?: string;
  client_secret?: string;
  scopes?: string[];
  audience_client_id?: string;
  grant_profile?: ApplicationIdpGrantProfile;
  tenant_claim?: string;
  tenant_value?: string;
  required_claims?: Record<string, string>;
}

export type ApplicationSecretStatus = "active" | "disabled" | "expired";

/**
 * A client secret of a confidential Application. `secret` (the plaintext)
 * is set only on the create response.
 */
export interface ApplicationSecret {
  id: Uuid;
  org_id: Uuid;
  application_id: Uuid;
  created_at: IsoDate;
  updated_at: IsoDate;
  secret_prefix: string;
  secret_suffix: string;
  name?: string | null;
  expires_at?: IsoDate | null;
  disabled_at?: IsoDate | null;
  last_used_at?: IsoDate | null;
  created_by_member_id: Uuid;
  secret?: string | null;
  status: ApplicationSecretStatus;
}

/** `POST /v1/applications/{id}/secrets` body. */
export interface ApplicationSecretCreateParams {
  name?: string;
}

/**
 * A signing key of a `jwks` Application: the public half, published at the
 * Application's JWKS URL.
 */
export interface ApplicationKey {
  id: Uuid;
  org_id: Uuid;
  application_id: Uuid;
  created_at: IsoDate;
  updated_at: IsoDate;
  kid: string;
  algorithm: string;
  public_key: string;
  created_by_member_id?: Uuid | null;
}
