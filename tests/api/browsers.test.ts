import { describe, expect, it, vi } from "vitest";
import { BrowsersApi, HttpClient } from "@introspection-sdk/introspection-node";

describe("BrowsersApi", () => {
  it("create() starts a sign-in and returns the page to show", async () => {
    const browser = {
      id: "b-1",
      live_view_url: "https://dp.test/v1/tasks/b-1/login#ticket",
      expires_at: "2026-12-24T00:15:00Z",
    };
    const request = vi.fn().mockResolvedValue({ task: {}, run: {}, browser });
    const body = { connector_id: "c-1", allowed_domains: ["login.test"] };
    const http = { request } as unknown as HttpClient;
    expect(await new BrowsersApi(http).create(body)).toEqual(browser);
    expect(request).toHaveBeenCalledWith({
      method: "POST",
      path: "/v1/tasks",
      schema: "TaskCreateResponse",
      body: { kind: "browser", metadata: { browser_sign_in: body } },
    });
  });

  it("create() refuses an answer with no page", async () => {
    const request = vi.fn().mockResolvedValue({ task: {}, run: {} });
    const http = { request } as unknown as HttpClient;
    await expect(
      new BrowsersApi(http).create({ connector_id: "c-1" }),
    ).rejects.toThrow("does not support website logins");
  });
});
