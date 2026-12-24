import type {
  Browser,
  BrowserCreateParams,
  BrowserListParams,
  BrowserUpdateParams,
} from "@introspection-sdk/types";
import { CollectionClient } from "./collection.js";
import type { ResourceHttpClient } from "./types.js";

/**
 * Standalone browsers (`/v1/browsers`).
 *
 * `create` returns at once with `status: "pending"`; poll `get` until it is
 * `ready`, then drive `cdp_ws_url` with any CDP client, including
 * `@introspection-sdk/browser-agent`. `delete` releases the browser and, when
 * it was created with `persist_profile`, writes its state back to the profile.
 */
export class BrowsersClient extends CollectionClient<
  Browser,
  BrowserCreateParams,
  BrowserListParams
> {
  constructor(http: ResourceHttpClient) {
    super(http, "/v1/browsers", "Browser", "Paginated<Browser>");
  }

  override create(body: BrowserCreateParams = {}): Promise<Browser> {
    return super.create(body);
  }

  update(browserId: string, body: BrowserUpdateParams): Promise<Browser> {
    return this.http.request<Browser>({
      method: "PATCH",
      path: this.itemPath(browserId),
      schema: "Browser",
      body,
    });
  }
}

export { BrowsersClient as BrowsersApi };
