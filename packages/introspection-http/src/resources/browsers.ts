import type {
  Browser,
  BrowserCreateParams,
  TaskCreateResponse,
} from "@introspection-sdk/types";
import type { ResourceHttpClient } from "./types.js";

/** Browsers people sign in to websites with. Each is a `browser` task. */
export class BrowsersClient {
  constructor(private readonly http: ResourceHttpClient) {}

  /**
   * Starts a browser for the caller's own person to sign in with, at the
   * project's browser provider. What they sign in to is saved as their
   * connection, and agents working for them can then use it.
   */
  async create(body: BrowserCreateParams): Promise<Browser> {
    const { browser } = await this.http.request<TaskCreateResponse>({
      method: "POST",
      path: "/v1/tasks",
      schema: "TaskCreateResponse",
      body: { kind: "browser", metadata: { browser_sign_in: body } },
    });
    if (!browser) {
      throw new Error("This Data Plane does not support website logins");
    }
    return browser;
  }
}

export { BrowsersClient as BrowsersApi };
