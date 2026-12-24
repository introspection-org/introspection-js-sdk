// What a driver and an action result may carry, and how a new tab attaches.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  BrowserSession,
  createBrowserTool,
  type Driver,
  type Observation,
} from "@introspection-sdk/browser-agent";
import { CdpConnection } from "../../packages/introspection-browser-agent/src/cdp.js";
import { findChrome, launchChrome, type LaunchedChrome } from "./chrome";

const chrome = findChrome();

describe.skipIf(!chrome)("browser session limits on Chromium", () => {
  let browser: LaunchedChrome;
  let server: Server;
  let url: string;
  let session: BrowserSession;

  beforeAll(async () => {
    browser = await launchChrome(chrome!);
    server = createServer((req, res) => {
      const { port } = server.address() as AddressInfo;
      res.setHeader("content-type", "text/html");
      res.end(`<title>${req.url}</title><input type="password" aria-label="Password">
        <input type="password" role="textbox" aria-label="Passphrase">
        <button onclick="document.querySelector('[role=textbox]').type = 'text'">Show</button>
        <button onclick="this.textContent = 'Pressed'">Press</button>
        <a href="http://localhost:${port}/outside">Leave</a>`);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    session = await BrowserSession.connect(browser.endpoint, {
      allowedDomains: ["127.0.0.1"],
    });
  });
  afterAll(async () => {
    session?.close();
    await browser?.close();
    server?.close();
  });

  const named = (o: Observation, name: string) =>
    o.elements.find((e) => e.name === name)!.element;

  it("never returns what was typed into a password field", async () => {
    await session.navigate({ url });
    const element = named(await session.observe(), "Password");
    const result = await session.act({
      element,
      action: "type",
      text: "hunter2",
    });
    expect(JSON.stringify(result)).not.toContain("hunter2");
    expect(JSON.stringify(result)).toContain("(set)");
  });

  it("masks a password field whatever role the page gives it, and once shown", async () => {
    await session.navigate({ url });
    const element = named(await session.observe(), "Passphrase");
    const typed = await session.act({
      element,
      action: "type",
      text: "hunter2",
    });
    const seen: unknown[] = [typed, await session.observe()];
    await session.act({
      element: named(await session.observe(), "Show"),
      action: "click",
    });
    const shown = await session.observe();
    expect(JSON.stringify([...seen, shown])).not.toContain("hunter2");
    expect(shown.elements.find((e) => e.name === "Passphrase")).toMatchObject({
      role: "password",
      value: "(set)",
    });
  });

  it("keeps a typed password out of the next request and the steps", async () => {
    await session.navigate({ url });
    const histories: string[] = [];
    const driver: Driver = {
      name: "typist",
      decide: async ({ observation, history }) => {
        histories.push(JSON.stringify(history));
        return history.length
          ? { op: "done", text: "ok" }
          : {
              op: "type",
              element: named(observation, "Password"),
              text: "hunter2",
            };
      },
    };
    const stepped: unknown[] = [];
    const result = await session.run({
      goal: "g",
      drivers: [driver],
      onStep: (step) => stepped.push(step),
    });
    expect(result.status).toBe("done");
    expect(JSON.stringify([histories, stepped, result])).not.toContain(
      "hunter2",
    );
    expect(result.steps[0]).toMatchObject({ op: "type", text: "(set)" });
    // The page itself did get the value.
    expect(
      (await session.observe()).elements.find((e) => e.name === "Password"),
    ).toMatchObject({ value: "(set)" });
  });

  it("passes the tool's cancellation into a run", async () => {
    await session.navigate({ url });
    const aborter = new AbortController();
    const tool = createBrowserTool({
      session,
      drivers: [
        {
          name: "slow",
          decide: async ({ observation }) => {
            aborter.abort();
            return { op: "click", element: named(observation, "Press") };
          },
        },
      ],
    });
    expect(
      await tool.call(
        { command: "run", goal: "g" },
        { signal: aborter.signal },
      ),
    ).toMatchObject({ status: "aborted", steps: [] });
    expect(named(await session.observe(), "Press")).toBeDefined();
  });

  it("stops a run before its driver sees a page outside the allowed domains", async () => {
    await session.navigate({ url });
    const seen: string[] = [];
    const driver: Driver = {
      name: "leaver",
      decide: async ({ observation }) => {
        seen.push(observation.url);
        return { op: "click", element: named(observation, "Leave") };
      },
    };
    const result = await session.run({ goal: "g", drivers: [driver] });
    expect(result).toMatchObject({
      status: "blocked",
      reason: expect.stringContaining("left the allowed domains"),
    });
    expect(result.url).toContain("//localhost:");
    expect(seen).toEqual([`${url}/`]);
  });

  it("does not act on a decision that arrives after the run was aborted", async () => {
    await session.navigate({ url });
    const aborter = new AbortController();
    const driver: Driver = {
      name: "slow",
      decide: async ({ observation }) => {
        aborter.abort();
        return { op: "click", element: named(observation, "Press") };
      },
    };
    const result = await session.run({
      goal: "g",
      drivers: [driver],
      signal: aborter.signal,
    });
    expect(result).toMatchObject({ status: "aborted", steps: [] });
    expect(named(await session.observe(), "Press")).toBeDefined();
  });

  it("attaches a new tab once, and finishes before using it", async () => {
    const send = CdpConnection.prototype.send;
    const done: string[] = [];
    const spy = vi
      .spyOn(CdpConnection.prototype, "send")
      .mockImplementation(async function (
        this: CdpConnection,
        ...args: Parameters<typeof send>
      ) {
        const result = await send.apply(this, args);
        // Holds the attachment open while both of its callers are waiting.
        if (args[0] === "Page.enable")
          await new Promise((r) => setTimeout(r, 200));
        done.push(args[0]);
        return result as never;
      });
    await session.navigate({ url: `${url}/new`, tab_id: "new" });
    spy.mockRestore();
    expect(done.filter((m) => m === "Target.attachToTarget")).toHaveLength(1);
    expect(done.indexOf("Page.navigate")).toBeGreaterThan(
      done.indexOf("Page.addScriptToEvaluateOnNewDocument"),
    );
  });

  it("knows where the tabs that were open before it connected are", async () => {
    await session.navigate({ url: `${url}/open` });
    const second = await BrowserSession.connect(browser.endpoint);
    const urls = (await second.tabList()).map((t) => t.url);
    second.close();
    expect(urls).toContain(`${url}/open`);
    expect(urls).not.toContain("");
  });
});
