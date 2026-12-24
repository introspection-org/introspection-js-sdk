import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CdpConnection } from "@introspection-sdk/browser-agent";
import { findChrome, launchChrome, type LaunchedChrome } from "./chrome";

const chrome = findChrome();
const DIST = "../../packages/introspection-browser/dist/api";
/** A customer's page: the view, with the browser's run played by the test. */
const APP = `<!doctype html><style>body{margin:0}#view{width:400px;height:250px}</style>
<div id="view"></div><script type="module">
import { showTaskBrowser } from "/task-browser.js";
window.runs = [];
window.pages = [];
// One attach to the browser's run, fed by the test.
const run = (width, signal) => {
  const waiting = [];
  const queue = [];
  const next = (step) => (waiting.length ? waiting.shift()(step) : queue.push(step));
  const opened = {
    width, signal,
    gives: (name, value) => next(() => ({ value: { type: "CUSTOM", name, value }, done: false })),
    ends: (status) => next(() => {
      if (status) throw Object.assign(new Error("no"), { status });
      return { done: true };
    }),
  };
  window.runs.push(opened);
  return { [Symbol.asyncIterator]: () => ({
    next: async () => (queue.shift() ?? (await new Promise((r) => waiting.push(r))))(),
  }) };
};
window.view = showTaskBrowser(document.getElementById("view"), run, {
  onPage: (url) => window.pages.push(url), onEnded: (reason) => { window.ended = reason; },
});
window.frame = () => {
  const canvas = Object.assign(document.createElement("canvas"), { width: 320, height: 200 });
  canvas.getContext("2d").fillRect(0, 0, 320, 200);
  return { data: canvas.toDataURL("image/jpeg").split(",")[1] };
};
</script>`;

describe.skipIf(!chrome)("a task's browser in a page", () => {
  let server: Server;
  let origin: string;
  let person: LaunchedChrome;
  let page: CdpConnection;
  let tab: string;

  const evaluate = async <T>(expression: string) => {
    const { result, exceptionDetails } = await page.send<{
      result: { value: T };
      exceptionDetails?: { text: string };
    }>("Runtime.evaluate", { expression, returnByValue: true }, tab);
    if (exceptionDetails) throw new Error(exceptionDetails.text);
    return result.value;
  };
  const runs = (count: number) =>
    expect
      .poll(() => evaluate("window.runs?.length ?? 0"), { timeout: 5_000 })
      .toBe(count);

  beforeAll(async () => {
    server = createServer((req, res) => {
      const module = /^\/(task-browser|live-view)\.js$/.exec(req.url ?? "");
      res.setHeader("content-type", module ? "text/javascript" : "text/html");
      res.end(
        module
          ? readFileSync(
              new URL(`${DIST}/${module[1]}.js`, import.meta.url),
              "utf8",
            )
          : req.url === "/app"
            ? APP
            : "hosted page",
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    person = await launchChrome(chrome!);
    page = await CdpConnection.connect(person.endpoint);
  });
  beforeEach(async () => {
    const { targetId } = await page.send<{ targetId: string }>(
      "Target.createTarget",
      { url: `${origin}/app` },
    );
    tab = (
      await page.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      })
    ).sessionId;
    await runs(1);
  });
  afterAll(async () => {
    page?.close();
    await person?.close();
    server?.close();
  });

  it("draws the picture and takes no input", async () => {
    expect(await evaluate("runs[0].width")).toBe(480);
    await evaluate(
      "runs[0].gives('browser_page',{url:'https://shop.test/'}); runs[0].gives('browser_frame',frame())",
    );
    await expect
      .poll(() => evaluate("document.querySelector('canvas').width"))
      .toBe(320);
    expect(await evaluate("pages")).toEqual(["https://shop.test/"]);
    expect(
      await evaluate(
        "document.getElementById('view').contains(document.elementFromPoint(50, 50)?.closest('canvas'))",
      ),
    ).toBe(false);
  });

  it("asks for a wider picture when it grows, and only then", async () => {
    await evaluate("document.getElementById('view').style.width = '460px'");
    await evaluate("document.getElementById('view').style.width = '1200px'");
    await runs(2);
    expect(
      await evaluate("runs.map((r) => [r.width, r.signal.aborted])"),
    ).toEqual([
      [480, true],
      [1280, false],
    ]);
    // The one it replaced has no more say.
    await evaluate("runs[0].ends(403)");
    await new Promise((r) => setTimeout(r, 100));
    expect(await evaluate("window.ended ?? null")).toBeNull();
  });

  it("shows a hosted browser's own page, taking no input, until another tab is in use", async () => {
    const hosted = (n: number, tab: string) =>
      `runs[0].gives('browser_view',{url:'${origin}/live?session=${n}',tab:'${tab}'})`;
    const frames =
      "[...document.querySelectorAll('iframe')].map((f) => [new URL(f.src).search, getComputedStyle(f).pointerEvents])";
    for (const [n, tab, shown] of [
      [0, "a", 0],
      // A reconnect brings the same tab a new address.
      [1, "a", 0],
      [2, "b", 2],
    ] as const) {
      await evaluate(hosted(n, tab));
      await new Promise((r) => setTimeout(r, 50));
      expect(await evaluate(frames)).toEqual([
        [`?session=${shown}&navbar=false`, "none"],
      ]);
    }
  });

  it.each([
    ["runs[0].ends()", "The browser has closed"],
    ["runs[0].ends(403)", "This browser cannot be watched"],
  ])("says why there is no more to see: %s", async (end, reason) => {
    await evaluate(end);
    await expect.poll(() => evaluate("window.ended")).toBe(reason);
    await runs(1);
  });

  it("leaves nothing behind when closed", async () => {
    await evaluate("view.close(); runs[0].ends()");
    expect(
      await evaluate("document.getElementById('view').childElementCount"),
    ).toBe(0);
    expect(await evaluate("runs[0].signal.aborted")).toBe(true);
    expect(await evaluate("window.ended ?? null")).toBeNull();
    await runs(1);
  });
});
