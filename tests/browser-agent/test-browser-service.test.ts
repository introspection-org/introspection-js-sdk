import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BrowserService,
  BrowserSession,
  RemoteBrowserSession,
  createBrowserTool,
  type BrowserEvent,
} from "@introspection-sdk/browser-agent";
import {
  findChrome,
  launchChrome,
  serveFixture,
  type FixtureServer,
  type LaunchedChrome,
} from "./chrome";

const chrome = findChrome();

describe.skipIf(!chrome)("a browser behind its service", () => {
  let browser: LaunchedChrome;
  let fixture: FixtureServer;
  let session: BrowserSession;
  let service: BrowserService;
  let server: Server;
  let remote: RemoteBrowserSession;

  beforeAll(async () => {
    browser = await launchChrome(chrome!);
    fixture = await serveFixture();
    session = await BrowserSession.connect(browser.endpoint, {
      allowedDomains: ["127.0.0.1"],
    });
    service = new BrowserService(session);
    server = createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer mine") {
        res.writeHead(401).end();
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      const { command, args } = JSON.parse(body);
      res.end(JSON.stringify(await service.handle(command, args)));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    remote = await RemoteBrowserSession.connect(`http://127.0.0.1:${port}`, {
      allowedDomains: ["127.0.0.1"],
      headers: { Authorization: "Bearer mine" },
    });
    await expect(
      RemoteBrowserSession.connect(`http://127.0.0.1:${port}`),
    ).rejects.toThrow(/answered 401/);
  });

  afterAll(async () => {
    server?.close();
    session?.close();
    await browser?.close();
    await fixture?.close();
  });

  it("drives the page through the browser tool, and hears of navigations first", async () => {
    const events: BrowserEvent[] = [];
    const stop = remote.onEvent((event) => events.push(event));
    const tool = createBrowserTool({ session: remote });
    await tool.call({ command: "navigate", url: fixture.url });
    const page = (await tool.call({ command: "observe" })) as {
      elements: { element: string; name: string }[];
    };
    const link = page.elements.find((e) => e.name.includes("Second page"))!;
    await tool.call({ command: "act", element: link.element, action: "click" });
    expect(await tool.call({ command: "observe" })).toMatchObject({
      title: "Second",
    });
    expect(
      events.some(
        (e) => e.type === "page.navigated" && e.url.endsWith("/second"),
      ),
    ).toBe(true);
    stop();
    expect(await remote.screenshot()).toMatchObject({
      mime_type: "image/jpeg",
    });
  });

  it("carries a browser error's code back", async () => {
    await expect(
      remote.act({ element: "el_nope", action: "click" }),
    ).rejects.toMatchObject({ name: "BrowserError" });
    await expect(
      remote.navigate({ url: "https://example.com/" }),
    ).rejects.toMatchObject({ code: "blocked_navigation" });
  });

  it.each([
    "javascript:document.cookie",
    "file:///etc/passwd",
    "chrome://version",
    "view-source:http://127.0.0.1/",
    "data:text/html,x",
  ])("does not open %s", async (url) => {
    expect(await service.handle("navigate", { url })).toMatchObject({
      error: { code: "blocked_navigation" },
    });
  });

  it.each([
    ["Storage.getCookies", {}],
    ["evaluate", { expression: "document.cookie" }],
    ["record", {}],
    ["constructor", {}],
    ["act", { element: "el_1", action: "upload", files: ["/etc/passwd"] }],
    ["observe", []],
    [undefined, {}],
  ])("refuses %s", async (command, args) => {
    const reply = await service.handle(command, args);
    expect(reply).toHaveProperty("error");
    expect(reply).not.toHaveProperty("result");
  });

  it("holds a caller to the commands it was given", async () => {
    const observing = new BrowserService(session, { commands: ["observe"] });
    expect(await observing.handle("observe", {})).toHaveProperty("result");
    expect(await observing.handle("tabs", {})).toHaveProperty("result");
    for (const [command, args] of [
      ["act", { element: "el_1", action: "click" }],
      ["click_at", { x: 1, y: 1 }],
      ["press", { keys: ["Enter"] }],
      ["scroll", { direction: "down" }],
      ["navigate", { url: fixture.url }],
      ["screenshot", {}],
    ] as const)
      expect(await observing.handle(command, args)).toMatchObject({
        error: { code: "not_allowed" },
      });
  });

  it("lets a caller that may run take each of its actions", async () => {
    const running = new BrowserService(session, { commands: ["run"] });
    expect(
      await running.handle("navigate", { url: fixture.url }),
    ).toHaveProperty("result");
    expect(await running.handle("observe", {})).toHaveProperty("result");
    expect(await running.handle("screenshot", {})).toMatchObject({
      error: { code: "not_allowed" },
    });
  });

  it("does not start with a command it does not know", () => {
    expect(
      () => new BrowserService(session, { commands: ["cookies" as never] }),
    ).toThrow(/unknown browser command/);
  });
});
