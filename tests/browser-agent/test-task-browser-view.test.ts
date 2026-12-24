import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CdpConnection } from "@introspection-sdk/browser-agent";
import { findChrome, launchChrome, type LaunchedChrome } from "./chrome";

const chrome = findChrome();
const DIST = "../../packages/introspection-browser/dist/api";
/** A customer's page: the view, with the Data Plane's socket and task played by the test. */
const APP = `<!doctype html><style>body{margin:0}#view{width:400px;height:250px}</style>
<div id="view"></div><script type="module">
import { showTaskBrowser } from "/task-browser.js";
window.sockets = [];
window.WebSocket = class extends EventTarget {
  static OPEN = 1;
  constructor(url) { super(); this.url = url; this.sent = []; window.sockets.push(this); }
  send(data) { this.sent.push(data); }
  close() { this.closed = true; }
  gives(message) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) })); }
  drops(code, reason) { this.dispatchEvent(new CloseEvent("close", { code, reason })); }
};
window.pages = [];
window.taskStatus = "running";
window.view = showTaskBrowser(document.getElementById("view"), {
  task: async () => {
    if (window.refuse) throw Object.assign(new Error("no"), { status: window.refuse });
    return { status: window.taskStatus };
  },
  streamUrl: (width) => "ws://dp.test/stream?width=" + width,
}, { onPage: (url) => window.pages.push(url), onEnded: (reason) => { window.ended = reason; } });
window.frame = () => {
  const canvas = Object.assign(document.createElement("canvas"), { width: 320, height: 200 });
  canvas.getContext("2d").fillRect(0, 0, 320, 200);
  return { type: "frame", data: canvas.toDataURL("image/jpeg").split(",")[1] };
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
  const sockets = (count: number) =>
    expect
      .poll(() => evaluate("window.sockets?.length ?? 0"), { timeout: 5_000 })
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
    await sockets(1);
  });
  afterAll(async () => {
    page?.close();
    await person?.close();
    server?.close();
  });

  it("draws the picture and sends nothing back", async () => {
    expect(await evaluate("sockets[0].url")).toBe(
      "ws://dp.test/stream?width=480",
    );
    await evaluate(
      "sockets[0].gives({type:'page',url:'https://shop.test/'}); sockets[0].gives(frame())",
    );
    await expect
      .poll(() => evaluate("document.querySelector('canvas').width"))
      .toBe(320);
    expect(await evaluate("pages")).toEqual(["https://shop.test/"]);
    for (const type of ["mousePressed", "mouseReleased"])
      await page.send(
        "Input.dispatchMouseEvent",
        { type, x: 50, y: 50, button: "left", clickCount: 1 },
        tab,
      );
    expect(await evaluate("sockets[0].sent")).toEqual([]);
  });

  it("asks for a wider picture when it grows, and only then", async () => {
    await evaluate("document.getElementById('view').style.width = '460px'");
    await evaluate("document.getElementById('view').style.width = '1200px'");
    await sockets(2);
    expect(await evaluate("sockets.map((s) => [s.url, !!s.closed])")).toEqual([
      ["ws://dp.test/stream?width=480", true],
      ["ws://dp.test/stream?width=1280", false],
    ]);
    // The one it replaced has no more say.
    await evaluate("sockets[0].drops(1008, 'late')");
    expect(await evaluate("window.ended ?? null")).toBeNull();
  });

  it("shows a hosted browser's own page, taking no input, and keeps it across a reconnect", async () => {
    const hosted = (n: number, tab: string) =>
      `sockets[${n}].gives({type:'hosted',url:'${origin}/live?session=${n}',tab:'${tab}'})`;
    const frames =
      "[...document.querySelectorAll('iframe')].map((f) => [new URL(f.src).search, getComputedStyle(f).pointerEvents])";
    await evaluate(hosted(0, "a"));
    const first = [["?session=0&navbar=false", "none"]];
    expect(await evaluate(frames)).toEqual(first);
    await evaluate("sockets[0].drops(1012, '')");
    await sockets(2);
    await evaluate(hosted(1, "a"));
    expect(await evaluate(frames)).toEqual(first);
    await evaluate(hosted(1, "b"));
    expect(await evaluate(frames)).toEqual([
      ["?session=1&navbar=false", "none"],
    ]);
  });

  it("waits for a browser until the task is over", async () => {
    await evaluate("sockets[0].drops(4009, '')");
    await sockets(2);
    await evaluate("taskStatus = 'completed'; sockets[1].drops(4009, '')");
    await expect
      .poll(() => evaluate("window.ended"), { timeout: 5_000 })
      .toBe("The browser has closed");
    await sockets(2);
  });

  it.each([
    ["sockets[0].drops(1008, 'Not yours')", "Not yours"],
    ["refuse = 404; sockets[0].drops(1006, '')", "This task cannot be opened"],
  ])("stops when it is refused: %s", async (refuse, reason) => {
    await evaluate(refuse);
    await expect
      .poll(() => evaluate("window.ended"), { timeout: 5_000 })
      .toBe(reason);
    await sockets(1);
  });

  it("leaves nothing behind when closed", async () => {
    await evaluate("view.close(); sockets[0].drops(1006, '')");
    expect(
      await evaluate("document.getElementById('view').childElementCount"),
    ).toBe(0);
    expect(await evaluate("sockets[0].closed")).toBe(true);
    await new Promise((r) => setTimeout(r, 1_200));
    await sockets(1);
  });
});
