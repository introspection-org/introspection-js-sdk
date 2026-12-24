import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  BrowserSession,
  openLiveView,
  type LiveView,
} from "@introspection-sdk/browser-agent";
import { CdpConnection } from "../../packages/introspection-browser-agent/src/cdp.js";
import type { LiveViewOutput } from "../../packages/introspection-browser-agent/src/live-view.js";
import { findChrome, launchChrome, type LaunchedChrome } from "./chrome";

const chrome = findChrome();
const COMPONENT = stripTypeScriptTypes(
  readFileSync(new URL("./live-view-page.ts", import.meta.url), "utf8"),
);

const STYLE =
  "<style>body{margin:0;font:16px sans-serif}input,button{position:absolute;left:20px;width:300px;height:40px}</style>";
const LOGIN = `<!doctype html><meta charset="utf-8"><title>Sign in</title>${STYLE}
<form method="post" action="/login">
<input name="email" style="top:20px"><input name="password" type="password" style="top:80px">
<button style="top:140px">Sign in</button></form>
<button style="top:200px" onclick="window.open('/sso','sso','width=400,height=300')">Single sign-on</button>`;
const SSO = `<!doctype html><title>SSO</title>${STYLE}
<button style="top:20px" onclick="document.cookie='sso=yes;path=/';window.close()">Allow</button>`;
/** A page that shows the browser: the component in it, joined to the test by a binding. */
const APP = `<!doctype html><title>App</title><style>body{margin:0}#view{width:800px;height:500px}</style>
<div id="view"></div><script type="module">
import { mountLiveView } from "/live-view.js";
window.pages = [];
mountLiveView(document.getElementById("view"), {
  connection: {
    send: (message) => window.toHost(JSON.stringify(message)),
    onMessage: (listener) => { window.fromHost = (json) => listener(JSON.parse(json)); },
  },
  onPage: (url) => window.pages.push(url),
});
window.ready = true;</script>`;

describe.skipIf(!chrome)("live view", { timeout: 60_000 }, () => {
  let server: Server;
  let origin: string;
  let hosted: LaunchedChrome;
  let person: LaunchedChrome;
  let page: CdpConnection;
  let tab: string;
  let view: LiveView;
  let posted = "";
  const errors: Error[] = [];
  let frames = 0;

  const evaluate = async <T>(expression: string) =>
    (
      await page.send<{ result: { value: T } }>(
        "Runtime.evaluate",
        { expression, returnByValue: true },
        tab,
      )
    ).result.value;
  const click = async (x: number, y: number) => {
    for (const type of ["mousePressed", "mouseReleased"])
      await page.send(
        "Input.dispatchMouseEvent",
        { type, x, y, button: "left", clickCount: 1 },
        tab,
      );
  };
  const press = async (key: string) => {
    const char = key.length === 1 ? { text: key } : {};
    const code = { Tab: 9, Backspace: 8, Enter: 13 }[key] ?? 0;
    await page.send(
      "Input.dispatchKeyEvent",
      {
        type: "keyDown",
        key,
        code: key,
        windowsVirtualKeyCode: code,
        ...char,
      },
      tab,
    );
    await page.send(
      "Input.dispatchKeyEvent",
      { type: "keyUp", key, code: key, windowsVirtualKeyCode: code },
      tab,
    );
  };
  const type = async (text: string) => {
    for (const char of text) await press(char);
  };
  const lastPage = () => evaluate<string>("window.pages.at(-1)");

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      if (req.url === "/live-view.js") {
        res.setHeader("content-type", "text/javascript");
        res.end(COMPONENT);
      } else if (req.method === "POST") {
        req.on("data", (chunk: Buffer) => (posted += chunk.toString()));
        req.on("end", () => {
          res.writeHead(302, {
            location: "/home",
            "set-cookie": "session=signed-in; Path=/; HttpOnly",
          });
          res.end();
        });
      } else if (req.url === "/to-home") {
        res.writeHead(302, { location: "/home?code=SECRET3" }).end();
      } else if (req.url === "/app") res.end(APP);
      else if (req.url === "/sso") res.end(SSO);
      else if (req.url?.startsWith("/home"))
        res.end("<title>Home</title>welcome");
      else res.end(LOGIN);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    [hosted, person] = await Promise.all([
      launchChrome(chrome!),
      launchChrome(chrome!),
    ]);

    page = await CdpConnection.connect(person.endpoint);
    const { targetId } = await page.send<{ targetId: string }>(
      "Target.createTarget",
      { url: "about:blank" },
    );
    tab = (
      await page.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      })
    ).sessionId;
    await page.send("Runtime.enable", {}, tab);
    await page.send("Runtime.addBinding", { name: "toHost" }, tab);
    await page.send("Page.navigate", { url: `${origin}/app` }, tab);
    await vi.waitFor(async () =>
      expect(await evaluate("window.ready")).toBe(true),
    );
    const early: unknown[] = [];
    page.on((event) => {
      if (event.method !== "Runtime.bindingCalled") return;
      const message: unknown = JSON.parse(event.params.payload as string);
      if (view) view.receive(message);
      else early.push(message);
    });
    view = await openLiveView(hosted.endpoint, {
      control: true,
      url: `${origin}/`,
      onError: (err) => errors.push(err),
      send: (message: LiveViewOutput) => {
        if (message.type === "frame") frames++;
        void evaluate(
          `window.fromHost(${JSON.stringify(JSON.stringify(message))})`,
        ).catch(() => undefined);
      },
    });
    early.forEach((message) => view.receive(message));
    view.receive({ type: "resize", width: 800, height: 500 });
  });
  afterAll(async () => {
    view?.close();
    page?.close();
    await Promise.all([hosted?.close(), person?.close()]);
    await new Promise((resolve) => server.close(resolve));
  });

  it("shows the hosted page at the size it is given", async () => {
    await expect
      .poll(() => evaluate("document.querySelector('canvas').width"))
      .toBe(800);
    expect(await evaluate("document.querySelector('canvas').height")).toBe(500);
    expect(await lastPage()).toBe(`${origin}/`);
    // The page's button is grey and the page is white, so the picture is real.
    expect(
      await evaluate(
        "new Set(document.querySelector('canvas').getContext('2d').getImageData(0,0,800,500).data).size",
      ),
    ).toBeGreaterThan(20);
  });

  it("follows a sign-in pop-up and comes back when it closes", async () => {
    await click(100, 220);
    await expect.poll(lastPage).toBe(`${origin}/sso`);
    await click(100, 40);
    await expect.poll(lastPage).toBe(`${origin}/`);
  });

  it("lets a person sign in with their mouse, keys and clipboard", async () => {
    await click(100, 40);
    await type("sam@example.tesst");
    await press("Backspace");
    await press("Backspace");
    await press("t");
    await press("Tab");
    // A password manager's paste arrives in one piece.
    await page.send("Input.insertText", { text: "p&ss wörd-1" }, tab);
    await press("Enter");
    await expect.poll(lastPage).toBe(`${origin}/home`);
    expect(Object.fromEntries(new URLSearchParams(posted))).toEqual({
      email: "sam@example.test",
      password: "p&ss wörd-1",
    });
    const signedIn = await CdpConnection.connect(hosted.endpoint);
    const { cookies } = await signedIn.send<{ cookies: { name: string }[] }>(
      "Storage.getCookies",
    );
    signedIn.close();
    expect(cookies.map((cookie) => cookie.name).sort()).toEqual([
      "session",
      "sso",
    ]);
    expect(errors).toEqual([]);
    expect(frames).toBeGreaterThan(3);
  });

  it("refuses a message that is not input, and keeps working", async () => {
    view.receive({ type: "Storage.getCookies" });
    view.receive({ type: "text", text: "x".repeat(5_000) });
    view.receive({ type: "pointer", action: "down", x: "1", y: 0 });
    view.receive(null);
    await expect.poll(() => errors.length).toBe(4);
    errors.length = 0;
    view.receive({ type: "resize", width: 640, height: 400 });
    await expect
      .poll(() => evaluate("document.querySelector('canvas').width"))
      .toBe(640);
  });

  it("watches an agent's browser without changing it", async () => {
    const agent = await launchChrome(chrome!);
    const session = await BrowserSession.connect(agent.endpoint);
    const size = async () => (await session.screenshot()).width;
    try {
      await session.navigate({ url: `${origin}/home?code=SECRET1#t=SECRET2` });
      const before = await size();
      const seen: LiveViewOutput[] = [];
      const refused: string[] = [];
      const watching = await openLiveView(agent.endpoint, {
        maxWidth: 320,
        send: (message) => void seen.push(message),
        onError: (err) => refused.push(err.message),
      });
      const last = () => seen.filter((m) => m.type === "page").at(-1);
      await expect.poll(() => seen.some((m) => m.type === "frame")).toBe(true);
      expect(last()).toEqual({ type: "page", url: `${origin}/` });
      watching.receive({ type: "text", text: "x" });
      watching.receive({ type: "resize", width: 400, height: 300 });
      await expect.poll(() => refused.length).toBe(2);
      const pages = () => seen.filter((m) => m.type === "page");
      const told = pages().length;
      await session.navigate({ url: `${origin}/to-home` });
      await expect.poll(() => pages().length).toBeGreaterThan(told);
      expect(new Set(pages().map((m) => JSON.stringify(m)))).toEqual(
        new Set([JSON.stringify({ type: "page", url: `${origin}/` })]),
      );
      expect(await size()).toBe(before);
      watching.close();
      expect((await session.observe()).text).toContain("welcome");
    } finally {
      session.close();
      await agent.close();
    }
  });

  it("shows the newest tab of a browser it joins, not its first empty one", async () => {
    const agent = await launchChrome(chrome!);
    const session = await BrowserSession.connect(agent.endpoint);
    let watching: LiveView | undefined;
    try {
      await session.navigate({ url: `${origin}/login`, tab_id: "new" });
      const seen: LiveViewOutput[] = [];
      watching = await openLiveView(agent.endpoint, {
        send: (message) => void seen.push(message),
      });
      // Long enough for the tabs Chrome announces by itself.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(seen.filter((m) => m.type === "page").at(-1)).toEqual({
        type: "page",
        url: `${origin}/`,
      });
    } finally {
      watching?.close();
      session.close();
      await agent.close();
    }
  });

  it("tells the person signing in the page's path, never its query", async () => {
    const own = await launchChrome(chrome!);
    const urls: string[] = [];
    const view = await openLiveView(own.endpoint, {
      control: true,
      url: `${origin}/to-home`,
      send: (m) => void (m.type === "page" && urls.push(m.url)),
    });
    try {
      await expect.poll(() => urls.at(-1)).toBe(`${origin}/home`);
      expect(urls.join()).not.toContain("SECRET");
    } finally {
      view.close();
      await own.close();
    }
  });

  it("waits for a slow reader instead of queueing frames", async () => {
    let waiting = 0;
    let most = 0;
    let count = 0;
    const slow = await openLiveView(hosted.endpoint, {
      send: async (message) => {
        if (message.type !== "frame") return;
        count++;
        most = Math.max(most, ++waiting);
        await new Promise((resolve) => setTimeout(resolve, 100));
        waiting--;
      },
    });
    const cdp = await CdpConnection.connect(hosted.endpoint);
    const { targetInfos } = await cdp.send<{
      targetInfos: { targetId: string; type: string }[];
    }>("Target.getTargets");
    const { sessionId } = await cdp.send<{ sessionId: string }>(
      "Target.attachToTarget",
      {
        targetId: targetInfos.find((t) => t.type === "page")!.targetId,
        flatten: true,
      },
    );
    await cdp.send(
      "Runtime.evaluate",
      {
        expression:
          "setInterval(() => (document.body.textContent = String(performance.now())), 10)",
      },
      sessionId,
    );
    await expect.poll(() => count, { timeout: 10_000 }).toBeGreaterThan(5);
    slow.close();
    cdp.close();
    // Chrome allows a few frames in flight, never one per change.
    expect(most).toBeLessThanOrEqual(4);
  });
});
