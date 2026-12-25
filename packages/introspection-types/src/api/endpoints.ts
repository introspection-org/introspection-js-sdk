import type { CursorParams, IsoDate, Uuid } from "./common.js";
import type { ProjectRef } from "./projects.js";
import type { RecipeTrainingProvider } from "./recipes.js";

/**
 * An endpoint's role. `inference` is a training run's checkpoint the
 * platform deploys on an inference backend ({@link EndpointInference}).
 */
export type EndpointKind =
  "llm" | "api" | "mcp" | "training" | "inference" | "browser";

/** Which browser a project's agents use. */
export interface EndpointBrowser {
  provider: "introspection" | "browserbase" | "kernel" | (string & {});
}

export interface EndpointMetadata {
  mcp_server_id?: string | null;
  connector_id?: Uuid | null;
  /**
   * The organization integration whose task member's own connection
   * authenticates this endpoint. Exclusive with `connector_id`.
   */
  integration_id?: Uuid | null;
  provider_app?: string | null;
  auth_audience?: string | null;
  extra_hosts?: string[];
}

/**
 * An endpoint (`/v1/endpoints`, Control Plane): a host a runtime's sandbox
 * may reach, with the headers the egress adds. Header values are returned
 * to an operator; `header_names` lists them for everyone else.
 */
/** Where an MCP endpoint's tool discovery stands. */
export type McpCheckStatus = "pending" | "ok" | "failed" | "skipped";

/**
 * The last `initialize` + `tools/list` run against a `kind: mcp` endpoint.
 * A worker owns the result; a client can only ask for a fresh check.
 */
export interface EndpointMcpCheck {
  /** Identifies one requested check; a result lands only on its own check. */
  check_id: Uuid;
  status: McpCheckStatus;
  requested_at: IsoDate;
  /** The member whose connection authenticates a connector-backed binding during the check. */
  requested_by_member_id?: Uuid | null;
  checked_at?: IsoDate | null;
  /** `serverInfo.name` the server reported. Display only. */
  server_name?: string | null;
  /** Tool names the server listed; null until a check succeeds. */
  tools?: string[] | null;
  /** Why the check failed or was skipped. */
  error_message?: string | null;
}

/**
 * Where an inference endpoint's checkpoint is deployed. `fireworks` and
 * `kubernetes` may answer 501 `inference_not_implemented` until the Control
 * Plane builds their deploy. A backend added later reaches the caller as the
 * server sent it.
 */
export type InferenceBackend = "baseten" | "fireworks" | "kubernetes";

/**
 * Where an inference endpoint's deployment stands. A worker owns it past
 * `deploying`; the endpoint binds into sessions only while `active`.
 * `failed` carries a `failure_reason` (delete the endpoint to deploy again),
 * `deleting` is being undeployed, and `disabled` is scaled to no replicas on
 * purpose, keeping the deployment. A status added later reaches the caller
 * as the server sent it.
 */
export type InferenceStatus =
  "deploying" | "active" | "failed" | "deleting" | "disabled";

/**
 * What an inference endpoint deploys: a training run's checkpoint, on the
 * backend's hardware. The `inference` block of `POST /v1/endpoints`.
 */
export interface EndpointInferenceSpec {
  backend: InferenceBackend;
  /** The training run whose checkpoint it serves; shown and linked, not read by the Control Plane. */
  training_task_id?: Uuid | null;
  /** The backend's checkpoint path, such as `bt://loops:{run}/sampler_weights/final`. */
  checkpoint: string;
  /** The checkpoint's base model. */
  base_model: string;
  /** The backend's name for the hardware, such as `RTX-PRO-6000:8`. */
  instance_type: string;
  /** `0` (the default) lets an idle model scale to zero. */
  min_replicas?: number;
  /** Defaults to `1`. */
  max_replicas?: number;
  /**
   * Baseten: an existing workspace secret that supplies `HF_TOKEN` for the
   * base weights. A Baseten deploy names exactly one of this and
   * `hf_endpoint_id`.
   */
  hf_secret_name?: string | null;
  /**
   * Baseten: the project's Hugging Face key (an endpoint on
   * `router.huggingface.co`). The deploy copies its token into the owner's
   * Baseten workspace as the secret Baseten downloads the base weights with.
   */
  hf_endpoint_id?: Uuid | null;
}

/**
 * A `kind: inference` endpoint's deployment: what was asked for and the
 * worker's progress on it.
 */
export interface EndpointInference {
  backend: InferenceBackend;
  training_task_id: Uuid | null;
  checkpoint: string;
  base_model: string;
  instance_type: string;
  min_replicas: number;
  max_replicas: number;
  hf_secret_name: string | null;
  hf_endpoint_id: Uuid | null;
  /** Identifies one deploy; a worker's write lands only on its own. */
  deploy_id: Uuid;
  status: InferenceStatus;
  failure_reason: string | null;
  /** Where the deployed model answers (OpenAI-compatible); null until `active`. */
  base_url: string | null;
  /** The `model` a request names on `base_url`; null until `active`. */
  model: string | null;
  /** The backend's own ids for the deployment, such as Baseten's `model_id`. */
  backend_ref: Record<string, string>;
  requested_at: IsoDate;
  updated_at: IsoDate;
}

/**
 * The part of an inference endpoint a PATCH may change besides `name`: its
 * replica range (both bounds together), and `enabled` (`false` scales a
 * deployed endpoint to no replicas and keeps it; `true` scales a disabled
 * one back up).
 */
export interface EndpointInferenceReplicas {
  min_replicas?: number;
  max_replicas?: number;
  enabled?: boolean;
}

/**
 * A Fireworks deployment shape a tuned model can be deployed on
 * (`GET /v1/endpoints/{id}/inference-shapes`); its `name` is an inference
 * spec's `instance_type`.
 */
export interface InferenceShape {
  name: string;
  display_name: string;
  accelerator_type: string | null;
  accelerator_count: number | null;
  precision: string | null;
}

export interface Endpoint {
  id: Uuid;
  org_id: Uuid;
  project_id: Uuid;
  name: string;
  host: string;
  base_url: string | null;
  kind: EndpointKind;
  metadata: EndpointMetadata;
  headers: Record<string, string>;
  header_names: string[];
  credential_refs: string[];
  assertion_claims: Record<string, string> | null;
  runtime_id: Uuid | null;
  runtime_group_id: Uuid | null;
  environment: string | null;
  verify_path: string | null;
  last_verified_at: IsoDate | null;
  authorized_application_id: Uuid | null;
  /** The last tool discovery run against a `kind: mcp` endpoint; null for other kinds. */
  mcp_check?: EndpointMcpCheck | null;
  /**
   * The training provider an endpoint on a provider's host trains on; null
   * otherwise.
   */
  training_provider?: RecipeTrainingProvider | null;
  /** A `kind: inference` endpoint's deployment; null for other kinds. */
  inference?: EndpointInference | null;
  /** The browser a `kind: browser` endpoint chooses; null for other kinds. */
  browser?: EndpointBrowser | null;
  created_by_member_id: Uuid;
  created_at: IsoDate;
  updated_at: IsoDate;
}

export interface EndpointListParams extends CursorParams {
  project?: ProjectRef;
  kind?: EndpointKind;
  runtime_id?: Uuid;
  /** A runtime group slug or id. */
  runtime?: string;
  environment?: string;
  mcp_server_id?: string;
}

/**
 * `POST /v1/endpoints`. A connector's authorization creates the MCP endpoint
 * it binds; this is the shape for the other kinds.
 */
export interface EndpointCreateParams {
  name: string;
  host: string;
  kind: EndpointKind;
  headers: Record<string, string>;
  base_url?: string | null;
  metadata?: EndpointMetadata;
  assertion_claims?: Record<string, string> | null;
  runtime_id?: Uuid | null;
  runtime_group_id?: Uuid | null;
  environment?: string | null;
  verify_path?: string | null;
  authorized_application_id?: Uuid | null;
  /**
   * What a `kind: inference` endpoint deploys. Its `host` is the backend's
   * API host and its `headers` the backend key's one credential reference
   * (Baseten: `Authorization: Api-Key ${NAME}`). The create answers 202 with
   * the endpoint `deploying`.
   */
  inference?: EndpointInferenceSpec | null;
}

/**
 * `PATCH /v1/endpoints/{id}`; a change to the host or headers re-verifies.
 * Only `name` and `inference` may change on a `kind: inference` endpoint.
 */
export type EndpointUpdateParams = Partial<
  Omit<EndpointCreateParams, "inference">
> & {
  /** Send `{}` to re-run tool discovery on a `kind: mcp` endpoint as the calling member. */
  mcp_check?: Record<string, never> | null;
  /** A `kind: inference` endpoint's new replica range, or `enabled`. */
  inference?: EndpointInferenceReplicas | null;
};
