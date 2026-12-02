import type {
  Endpoint,
  EndpointCreateParams,
  EndpointListParams,
  EndpointUpdateParams,
  InferenceShape,
  ProjectRef,
  Uuid,
} from "@introspection-sdk/types";
import type { HttpClient } from "../http.js";
import { ProjectScopedResource, projectQuery } from "./project-scoped.js";

/**
 * `/v1/endpoints` (Control Plane): the hosts a project's runtimes may reach
 * through the egress, with the headers the egress adds. A connector's
 * authorization creates the MCP endpoint it binds. A `kind: inference`
 * endpoint's create answers 202 with it `deploying`, and its delete 202
 * while the backend undeploys it. Gated on `endpoints:read` /
 * `endpoints:write` / `endpoints:delete`.
 */
export class EndpointsApi extends ProjectScopedResource<
  Endpoint,
  EndpointCreateParams,
  EndpointUpdateParams,
  EndpointListParams
> {
  constructor(http: HttpClient) {
    super(http, "/v1/endpoints", "Endpoint", "Paginated<Endpoint>");
  }

  /**
   * `GET /v1/endpoints/{id}/inference-shapes?model=…`: the hardware a
   * Fireworks key (`id`) can deploy a tuned `model`
   * (`accounts/{account}/models/{model}`) on, asked through the key the
   * endpoint holds. Another backend's key answers 422
   * `inference_shapes_unsupported`.
   */
  inferenceShapes(
    id: Uuid,
    model: string,
    project?: ProjectRef,
  ): Promise<InferenceShape[]> {
    return this.http.request<InferenceShape[]>({
      method: "GET",
      path: `${this.itemPath(id)}/inference-shapes`,
      query: { ...projectQuery(project), model },
      schema: "InferenceShape[]",
    });
  }
}
