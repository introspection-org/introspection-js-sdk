import { describe, expect, it, vi } from "vitest";
import { BrowsersApi, HttpClient } from "@introspection-sdk/introspection-node";

describe("BrowsersApi", () => {
  it("create() starts a sign-in and returns the page to show", async () => {
    const browser = {
      id: "b-1",
      live_view_url: "https://dp.test/v1/browsers/b-1/login#ticket",
      expires_at: "2026-12-24T00:15:00Z",
    };
    const request = vi.fn().mockResolvedValue(browser);
    const body = { connector_id: "c-1", allowed_domains: ["login.test"] };
    const http = { request } as unknown as HttpClient;
    expect(await new BrowsersApi(http).create(body)).toEqual(browser);
    expect(request).toHaveBeenCalledWith({
      method: "POST",
      path: "/v1/browsers",
      schema: "Browser",
      body,
    });
  });
});
