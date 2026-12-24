// Recording on real Chromium: what is captured, what never leaves the page,
// and that what comes out plays back in rrweb's own player.
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  BrowserSession,
  type RecordingChunk,
  type RecordingLine,
  type RecordingOptions,
} from "@introspection-sdk/browser-agent";
import type { RecordedAsset } from "../../packages/introspection-browser-agent/src/recording.js";
import { CdpConnection } from "../../packages/introspection-browser-agent/src/cdp.js";
import { findChrome, launchChrome, type LaunchedChrome } from "./chrome";

const require = createRequire(import.meta.url);
const chrome = findChrome();
const META = 4;
const SNAPSHOT = 2;

const page = (
  name: string,
) => `<!doctype html><html><head><title>${name}</title>
</head><body><h1>${name}</h1><input aria-label="Search"><input type="password" aria-label="Password">
<button>Add row</button><a href="/two">Next page</a><a href="/popup" target="_blank">Open popup</a>
<a href="https://files.example/report.pdf?signature=SECRET1">Report</a><img src="/chart.png?token=SECRET2">
<form action="save?key=SECRET3#SECRET4"></form><p style="background:url(/bg.png?token=SECRET5)">Really? #1</p>
<p>See https://files.example/a?id=(1)&signature=SECRET8 soon</p>
<p style="background:url('https://files.example/b.png?t=SECRET9') red">Styled</p>
<p style="background:url('https://files.example/c.png?id=(1)&token=SECRET10#a(2)SECRET11') blue">Single</p>
<p style='background:url("https://files.example/d(1).png?id=(1)&token=SECRET12#SECRET13") green'>Double</p>
<p style='background:url( "/e.png?id=(1)&token=SECRET14" )'>Spaced</p>
<p style="background:url('/f.png?a=\'(1)&token=SECRET15') teal">Escaped</p>
<svg><rect style="fill:url(#gradient)"></rect></svg><ul id="rows"></ul><p id="seen"></p><script src="/app.js"></script></body></html>`;

const APP = `document.querySelector("button").onclick = () => {
  const row = document.createElement("li");
  row.textContent = "row added";
  document.getElementById("rows").append(row);
};
document.getElementById("seen").textContent =
  "recorder visible: " + Object.getOwnPropertyNames(window).some((n) => /introspectionRecord|rrweb/i.test(n));`;

const linesOf = (chunks: RecordingChunk[]): RecordingLine[] =>
  chunks.flatMap((c) =>
    gunzipSync(c.data)
      .toString()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as RecordingLine),
  );

describe.skipIf(!chrome)("recording on Chromium", () => {
  let browser: LaunchedChrome;
  let server: Server;
  let url: string;
  let session: BrowserSession;
  let chunks: RecordingChunk[];
  let errors: Error[];

  const start = (options: Partial<RecordingOptions> = {}) =>
    session.record({
      onChunk: async (chunk) => {
        chunks.push(chunk);
      },
      onError: (err) => errors.push(err),
      ...options,
    });
  const element = async (name: string) =>
    (await session.observe()).elements.find((e) => e.name === name)!.element;
  const click = async (name: string) =>
    session.act({ element: await element(name), action: "click" });
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 100 && !done(); i++)
      await new Promise((r) => setTimeout(r, 50));
    expect(done()).toBe(true);
  };

  beforeAll(async () => {
    browser = await launchChrome(chrome!);
    server = createServer((req, res) => {
      if (req.url === "/app.js") {
        res.setHeader("content-type", "text/javascript");
        return res.end(APP);
      }
      const { pathname, port } = new URL(req.url!, url);
      if (pathname === "/pixel") {
        res.setHeader("content-type", "image/svg+xml");
        return res.end(
          `<svg xmlns="http://www.w3.org/2000/svg">${req.url!.length}</svg>`,
        );
      }
      if (pathname === "/other.css") {
        res.setHeader("content-type", "text/css");
        return res.end("h1{background:url(pixel?key=SECRET-css-long)}");
      }
      res.setHeader("content-type", "text/html");
      if (pathname === "/pictures")
        return res.end(`<!doctype html><h1>Pictures</h1>
<link rel="stylesheet" href="http://localhost:${port}/other.css">
<img src="/pixel?key=SECRET-a"><img src="/pixel?key=SECRET-bb">`);
      // A page this strict refuses an injected <script>.
      res.setHeader(
        "content-security-policy",
        "default-src 'none'; script-src 'self'",
      );
      if (req.url === "/slashes") return res.end("/".repeat(2_000_000));
      res.end(page(req.url === "/two" ? "Page two" : "Page one"));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const address = server.address();
    url = `http://127.0.0.1:${typeof address === "object" ? address!.port : 0}/`;
  });

  afterAll(async () => {
    session?.close();
    await browser?.close();
    await new Promise((r) => server.close(r));
  });

  beforeEach(async () => {
    session?.close();
    session = await BrowserSession.connect(browser.endpoint);
    await session.navigate({ url });
    chunks = [];
    errors = [];
  });

  it("captures the open page, its changes and the pages after it", async () => {
    const recording = await start();
    await click("Add row");
    await click("Next page");
    await session.observe();
    await recording.stop();

    const lines = linesOf(chunks);
    const text = JSON.stringify(lines);
    expect(text).toContain("row added");
    expect(text).toContain("Page two");
    expect(text).toContain("recorder visible: false");
    expect(lines.filter((l) => l.event.type === SNAPSHOT)).toHaveLength(2);
    expect(errors).toEqual([]);
  });

  it("does not throw inside the page for every element", async () => {
    // rrweb catches these itself, so only a debugger sees them.
    let thrown = 0;
    const tab = [...session["tabs"].values()][0]!;
    const off = session["cdp"].on((event) => {
      if (event.method !== "Debugger.paused") return;
      thrown++;
      void session["cdp"].send("Debugger.resume", {}, tab.sessionId);
    });
    await session["cdp"].send("Debugger.enable", {}, tab.sessionId);
    await session["cdp"].send(
      "Debugger.setPauseOnExceptions",
      { state: "all" },
      tab.sessionId,
    );
    const recording = await start();
    await recording.stop();
    await session["cdp"].send("Debugger.disable", {}, tab.sessionId);
    off();
    expect(linesOf(chunks).some((l) => l.event.type === SNAPSHOT)).toBe(true);
    expect(thrown).toBe(0);
  });

  it("never sends what is typed", async () => {
    const recording = await start();
    for (const [name, text] of [
      ["Search", "private-query"],
      ["Password", "hunter2"],
    ] as const)
      await session.act({
        element: await element(name),
        action: "type",
        text,
      });
    await recording.stop();

    const text = JSON.stringify(linesOf(chunks));
    expect(text).toContain("*".repeat("private-query".length));
    expect(text).not.toContain("private-query");
    expect(text).not.toContain("hunter2");
  });

  it("never sends a URL's query or fragment", async () => {
    await session.navigate({
      url: `${url}?id=(value)&login=SECRET6#(x)SECRET7`,
    });
    const recording = await start();
    await recording.stop();
    const text = JSON.stringify(linesOf(chunks));
    expect(text).not.toContain("SECRET");
    for (const kept of [
      "/report.pdf",
      "/chart.png",
      "save",
      "/bg.png",
      "/b.png",
      " soon",
      "red",
      "blue",
      "/d(1).png",
      "green",
      "/e.png",
      "teal",
      "url(#gradient)",
    ])
      expect(text).toContain(kept);
    expect(text).toContain("Really? #1");
  });

  const assets = () =>
    linesOf(chunks)
      .filter((l) => l.event.type === 5)
      .map((l) => (l.event.data as { payload: RecordedAsset }).payload);

  it.each(["before", "after"])(
    "keeps the files of a page opened %s recording starts, and no query",
    async (when) => {
      if (when === "before") await session.navigate({ url: `${url}pictures` });
      const recording = await start();
      if (when === "after") await session.navigate({ url: `${url}pictures` });
      await recording.stop();

      const images = assets().filter((a) => a.type === "Image");
      expect(new Set(images.map((a) => a.url)).size).toBe(3);
      expect(new Set(images.map((a) => a.body)).size).toBe(3);
      const [sheet] = assets().filter((a) => a.type === "Stylesheet");
      const text = JSON.stringify(linesOf(chunks));
      const [, inSheet] = /url\("([^"]+)"\)/.exec(sheet!.body)!;
      expect(images.map((a) => a.url)).toContain(inSheet);
      for (const image of images.filter((a) => a.url !== inSheet))
        expect(text).toContain(`"src":"${image.url}"`);
      expect(text).not.toContain("SECRET");
    },
  );

  it("keeps no files when the page's text is masked", async () => {
    const recording = await start({ maskText: true });
    await session.navigate({ url: `${url}pictures` });
    await recording.stop();
    expect(assets()).toEqual([]);
  });

  it("is not slowed by a page built to look like endless URLs", async () => {
    await session.navigate({ url: `${url}slashes` });
    const recording = await start();
    const began = Date.now();
    await recording.stop();
    expect(linesOf(chunks).length).toBeGreaterThan(0);
    expect(Date.now() - began).toBeLessThan(3_000);
  });

  it("records the other tabs when one cannot be, and still stops", async () => {
    const lost = await session.navigate({ url: `${url}two`, tab_id: "new" });
    const send = CdpConnection.prototype.send;
    let refused = false;
    const spy = vi
      .spyOn(CdpConnection.prototype, "send")
      .mockImplementation(function (
        this: CdpConnection,
        ...args: Parameters<typeof send>
      ) {
        if (args[0] === "Runtime.addBinding" && !refused) {
          refused = true;
          return Promise.reject(new Error("Session with given id not found."));
        }
        return send.apply(this, args) as never;
      });
    const recording = await start();
    spy.mockRestore();
    await recording.stop();
    expect(errors.map((e) => e.message)).toEqual([
      expect.stringContaining("is not recorded"),
    ]);
    expect(linesOf(chunks).some((l) => l.event.type === SNAPSHOT)).toBe(true);
    expect(lost.tab_id).toBeTruthy();
    await (await start()).stop();
  });

  it("masks page text when asked", async () => {
    const recording = await start({ maskText: true });
    await click("Add row");
    await recording.stop();
    const text = JSON.stringify(linesOf(chunks));
    expect(text).not.toContain("row added");
    expect(text).not.toContain("Add row");
  });

  it("records a tab the page opens, as its own stream", async () => {
    const known = new Set((await session.tabList()).map((t) => t.tab_id));
    const recording = await start({ flushMs: 50 });
    await click("Open popup");
    const popupSnapshots = () =>
      linesOf(chunks).filter(
        (l) => l.event.type === SNAPSHOT && !known.has(l.tab_id),
      );
    await until(() => popupSnapshots().length > 0);
    await recording.stop();
    expect(JSON.stringify(popupSnapshots())).toContain("Page one");
  });

  it("leaves out what a tab showed before the agent first went there", async () => {
    const { tab_id } = await session.navigate({ url: `${url}pictures` });
    const agent = await BrowserSession.connect(browser.endpoint);
    try {
      const recording = await agent.record({
        onChunk: async (chunk) => void chunks.push(chunk),
        onError: (err) => errors.push(err),
      });
      await agent.navigate({ url: `${url}two`, tab_id });
      await recording.flush();
      const first = JSON.stringify(linesOf(chunks));
      expect(first).toContain("Page two");
      expect(first).not.toMatch(/pictures|pixel/i);
      await agent.navigate({ url: `${url}pictures`, tab_id });
      await recording.stop();
    } finally {
      agent.close();
    }
    // From then on it is the agent's tab, its files included.
    expect(JSON.stringify(linesOf(chunks))).toMatch(
      /Pictures.*svg\+xml;base64/,
    );
    expect(errors).toEqual([]);
  });

  it("leaves out a page outside the agent's sites", async () => {
    const { tab_id } = await session.navigate({ url: `${url}pictures` });
    const agent = await BrowserSession.connect(browser.endpoint, {
      allowedDomains: ["shop.example.com"],
    });
    try {
      const recording = await agent.record({
        onChunk: async (chunk) => void chunks.push(chunk),
        onError: (err) => errors.push(err),
      });
      await agent.observe({ tab_id }).catch(() => undefined);
      await agent.screenshot({ tab_id }).catch(() => undefined);
      await recording.stop();
    } finally {
      agent.close();
    }
    expect(linesOf(chunks)).toEqual([]);
  });

  it("leaves out a tab a person opens in the same browser", async () => {
    const recording = await start();
    const known = (await session.tabList()).length;
    const { webSocketDebuggerUrl } = (await (
      await fetch(`${browser.endpoint}/json/version`)
    ).json()) as { webSocketDebuggerUrl: string };
    const person = new WebSocket(webSocketDebuggerUrl);
    await new Promise((r) => person.addEventListener("open", r));
    person.send(
      JSON.stringify({
        id: 1,
        method: "Target.createTarget",
        params: { url: `${url}two` },
      }),
    );
    let theirs: string | undefined;
    for (let i = 0; i < 100 && !theirs; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const tabs = await session.tabList();
      theirs = tabs.slice(known).find((t) => t.url.endsWith("two"))?.tab_id;
    }
    await session.observe();
    await recording.flush();
    expect(theirs).toBeDefined();
    expect(JSON.stringify(linesOf(chunks))).not.toContain("Page two");

    await session.observe({ tab_id: theirs });
    await recording.stop();
    person.close();
    expect(JSON.stringify(linesOf(chunks))).toContain("Page two");
  });

  it("hands over one chunk per flush, and none when nothing changed", async () => {
    const recording = await start();
    await click("Add row");
    expect(chunks).toEqual([]);
    await recording.flush();
    expect(chunks).toHaveLength(1);
    expect(JSON.stringify(linesOf(chunks))).toContain("row added");
    await recording.flush();
    await recording.stop();
    expect(chunks).toHaveLength(1);
  });

  it("hands over a chunk before its buffer fills", async () => {
    const recording = await start();
    await recording.flush();
    const snapshot = gunzipSync(chunks[0]!.data).length;
    await recording.stop();
    chunks = [];
    const small = await start({ maxBufferBytes: Math.ceil(snapshot * 1.5) });
    await until(() => chunks.length > 0);
    await small.stop();
    expect(errors).toEqual([]);
  });

  it("hands over chunks on a timer, without the agent acting", async () => {
    const recording = await start({ flushMs: 50 });
    await until(() => chunks.length > 0);
    const before = chunks.length;
    await click("Add row");
    await until(() => chunks.length > before);
    await recording.stop();
    expect(chunks.map((c) => c.seq)).toEqual(chunks.map((_, i) => i));
  });

  it("snapshots again after losing a chunk, so the rest still plays", async () => {
    let failures = 0;
    const recording = await start({
      flushMs: 50,
      onChunk: async (chunk) => {
        if (failures++ === 0) throw new Error("upload failed");
        chunks.push(chunk);
      },
    });
    await until(() => chunks.length > 0);
    await recording.stop();
    expect(errors.map((e) => e.message)).toEqual([
      "recording chunk 0 was lost",
    ]);
    expect(chunks[0]!.seq).toBe(1);
    const current = (await session.tabList()).find((t) => t.active)!.tab_id;
    const types = linesOf(chunks)
      .filter((l) => l.tab_id === current)
      .map((l) => l.event.type);
    const resumed = types.slice(types.indexOf(META));
    expect(resumed.find((type) => type !== META)).toBe(SNAPSHOT);
  });

  it("drops events rather than grow past its buffer, and says so", async () => {
    const recording = await start({ maxBufferBytes: 10 });
    await until(() => errors.length > 0);
    await click("Add row");
    await recording.stop();
    expect(chunks).toEqual([]);
    expect(errors[0]!.message).toMatch(/buffer full/);
  });

  it("stops capturing once stopped, and can start again", async () => {
    await (await start()).stop();
    const before = chunks.length;
    await click("Add row");
    expect(chunks).toHaveLength(before);
    const again = await start();
    await again.stop();
    expect(
      linesOf(chunks.slice(before)).some((l) => l.event.type === SNAPSHOT),
    ).toBe(true);
  });

  it("leaves nothing running when stopped before the page has loaded", async () => {
    await session.navigate({ url: "about:blank" });
    const loading = session.navigate({ url });
    await (await start()).stop();
    await loading;
    const before = chunks.length;
    const again = await start();
    await click("Add row");
    await again.stop();
    expect(JSON.stringify(linesOf(chunks.slice(before)))).toContain(
      "row added",
    );
  });

  it("plays back in rrweb's player", async () => {
    const recording = await start();
    await click("Add row");
    await recording.stop();
    const events = linesOf(chunks).map((l) => l.event);

    const player = readFileSync(
      join(dirname(require.resolve("rrweb")), "../umd/rrweb.min.js"),
      "utf8",
    );
    const cdp = await CdpConnection.connect(browser.endpoint);
    const { targetId } = await cdp.send<{ targetId: string }>(
      "Target.createTarget",
      { url: "about:blank" },
    );
    const { sessionId } = await cdp.send<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId, flatten: true },
    );
    await cdp.send("Runtime.evaluate", { expression: player }, sessionId);
    const { result } = await cdp.send<{ result: { value: string } }>(
      "Runtime.evaluate",
      {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const p = new rrweb.Replayer(${JSON.stringify(events)}, { speed: 8 });
          await new Promise((r) => { p.on("finish", r); p.play(); });
          await new Promise((r) => setTimeout(r, 200));
          return p.iframe.contentDocument.body.innerText;
        })()`,
      },
      sessionId,
    );
    await cdp.send("Target.closeTarget", { targetId });
    cdp.close();
    expect(result.value).toContain("Page one");
    expect(result.value).toContain("row added");
  });
});
