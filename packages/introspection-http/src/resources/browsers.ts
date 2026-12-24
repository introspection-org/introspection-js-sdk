import type { Browser, BrowserCreateParams } from "@introspection-sdk/types";
import type { ResourceHttpClient } from "./types.js";

/** Browsers people sign in to websites with (`/v1/browsers`). */
export class BrowsersClient {
  constructor(private readonly http: ResourceHttpClient) {}

  /**
   * Starts a browser for the caller's own person to sign in with, at the
   * project's browser provider. What they sign in to is saved as their
   * connection, and agents working for them can then use it.
   */
  create(body: BrowserCreateParams): Promise<Browser> {
    return this.http.request<Browser>({
      method: "POST",
      path: "/v1/browsers",
      schema: "Browser",
      body,
    });
  }
}

export { BrowsersClient as BrowsersApi };
