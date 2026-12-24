import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { CdpConnection, CdpEvent } from "./cdp.js";

const compress = promisify(gzip);
const require = createRequire(import.meta.url);

const WORLD = "introspection-recording";
const BINDING = "__introspectionRecord";
/** rrweb's event type that opens a page or a fresh snapshot. */
const META = 4;

/** rrweb's event type for what a recorder adds of its own. */
const CUSTOM = 5;

/** The tag of a custom event that holds a file the page loaded. */
const ASSET_TAG = "introspection.asset";
/** Larger files are left out: a gap in a replay costs less than their size. */
const MAX_ASSET_BYTES = 2 * 1024 * 1024;
const MAX_ASSETS_BYTES = 32 * 1024 * 1024;
const ASSET_TYPES = new Set(["Image", "Font", "Stylesheet"]);

/**
 * The payload of an `ASSET_TAG` event, so a player never asks the site for it.
 * @internal Exported for tests only.
 */
export interface RecordedAsset {
  /** As events write it: no query, but a fingerprint of the one it had. */
  url: string;
  type: "Image" | "Font" | "Stylesheet";
  /** A stylesheet's text, its addresses absolute; anything else as a `data:` URL. */
  body: string;
}

/** One change to a page, in rrweb's own format. */
export interface RecordedEvent {
  type: number;
  timestamp: number;
  data: unknown;
}

/** One line of a chunk. A tab is its own rrweb stream. */
export interface RecordingLine {
  tab_id: string;
  event: RecordedEvent;
}

export interface RecordingChunk {
  /**
   * From 0, in capture order. A missing number is a lost chunk: skip each
   * tab's events after it up to that tab's next meta event (rrweb type 4).
   */
  seq: number;
  started_at: number;
  ended_at: number;
  events: number;
  /** Gzipped JSON lines, one `RecordingLine` each. */
  data: Uint8Array;
}

export interface RecordingOptions {
  /** Stores one chunk. Called one at a time, in order; rejecting loses it. */
  onChunk(chunk: RecordingChunk): Promise<void>;
  /** Told of every chunk lost and every page that could not be recorded. */
  onError(error: Error): void;
  /**
   * Also hands over a chunk this often, if anything changed. Default: only on
   * `flush`, on `stop` and when half the buffer is used.
   */
  flushMs?: number;
  /** Most uncompressed text held in memory before events are dropped. Default 16 MiB. */
  maxBufferBytes?: number;
  /**
   * Replaces page text with asterisks too, and leaves out images and fonts,
   * which can show it. Input values always are masked.
   */
  maskText?: boolean;
}

export interface Recording {
  /** Hands over what was captured so far, once it is stored or lost. */
  flush(): Promise<void>;
  /** Stops capturing and hands over what is left. */
  stop(): Promise<void>;
}

export interface RecordedTab {
  targetId: string;
  sessionId: string;
}

interface AssetRequest {
  url: string;
  type: RecordedAsset["type"];
}

interface TabState extends RecordedTab {
  /** The injected script, to remove when recording stops. */
  script?: string;
  /** Still on the page before the first one to record, whose files are left out. */
  waiting: boolean;
  /** Events were lost, so the rest are unplayable until a fresh snapshot. */
  broken: boolean;
}

/** A string that is one URL, whatever its tail holds; not a quote inside a string. */
const WHOLE_URL =
  /(?<!\\)"((?:[a-z][a-z0-9+.-]*:)?\/\/[^"\\?#]*)[?#](?:[^"\\]|\\.)*"/gi;
/**
 * A CSS `url()`, or else a run of characters a URL can hold. A quoted one ends
 * at its quote and may hold brackets; a bare one ends at its bracket. A quote
 * escaped in the CSS is inside it. No part rescans text, so a hostile page
 * cannot make this slow. `url(#id)` and `data:` carry no address.
 */
const CSS_ESCAPE = String.raw`\\\\(?:\\.|[^"\\])`;
const EMBEDDED_URL = new RegExp(
  [
    // Double quotes, which JSON escapes.
    String.raw`(url\(\s*\\"(?!data:|#)(?:[^"\\?#]|${CSS_ESCAPE}|\\[^"\\])*)(?:[?#](?:[^"\\]|${CSS_ESCAPE}|\\[^"\\])*)?`,
    String.raw`(url\(\s*'(?!data:|#)(?:[^'"\\?#]|${CSS_ESCAPE}|\\[^\\])*)(?:[?#](?:[^'"\\]|${CSS_ESCAPE}|\\[^\\])*)?`,
    String.raw`(url\(\s*(?!data:|#)(?:[^\s"'()\\?#]|${CSS_ESCAPE})*)(?:[?#](?:[^\s"'()\\]|${CSS_ESCAPE})*)?`,
    String.raw`(?:(?!url\()[^\s"'<>\\])+`,
  ].join("|"),
  "gi",
);
/**
 * A parameter anywhere else, as in a relative URL in text, or in CSS that rrweb
 * made absolute and broke, but not a CSS selector such as `&[open=x]`. One pass:
 * no class holds its own first character.
 */
const PARAMETER = /\?[\w.%[\]-]*=|&[\w%][\w.%[\]-]*=|#[\w.%-]+=/;
/** A relative URL, which only its attribute's name gives away. */
const RELATIVE_URL_TAIL =
  /("(?:href|xlink:href|src|action|formaction|poster|background|cite|ping)":"(?!data:|#)[^"\\?#]*)[?#](?:[^"\\]|\\.)*"/g;

/** What a page loads a file by. A link's address is also one; nothing shows it. */
const FILE_URL =
  /("(?:src|href|xlink:href|poster)":")(https?:\/\/[^"\\]*)(?=")/g;
const SRCSET = /("(?:srcset|imagesrcset)":")([^"\\]*)(?=")/g;
/** Stands for a fingerprint's `#` until every pass is done, so none removes it. */
const MARK = "\uffff";

/**
 * Tells apart two addresses that differ only in the query `stripUrls` removes,
 * as every thumbnail of an image search does. Keyed for one recording and the
 * key is never stored, so a fingerprint gives nothing of the query away.
 */
type Fingerprint = (url: string) => string;

function fingerprints(): Fingerprint {
  const key = randomBytes(32);
  return (url) => {
    if (!url.includes("?")) return "";
    let href = url;
    try {
      const parsed = new URL(url);
      parsed.hash = "";
      if (!parsed.search) return "";
      href = parsed.href;
    } catch {
      return "";
    }
    const digest = createHmac("sha256", key).update(href).digest("base64url");
    return `${MARK}a=${digest.slice(0, 22)}`;
  };
}

const withoutTail = (url: string): string => url.replace(/[?#].*$/s, "");

/** Drops what can carry a credential from every URL in an event's JSON. */
function stripUrls(json: string, fingerprint: Fingerprint): string {
  const strip = (url: string) => withoutTail(url) + fingerprint(url);
  return json
    .replace(FILE_URL, (_, key: string, url: string) => key + strip(url))
    .replace(
      SRCSET,
      (_, key: string, set: string) =>
        key + set.replace(/https?:\/\/\S+/g, (url) => strip(url)),
    )
    .replace(WHOLE_URL, '"$1"')
    .replace(EMBEDDED_URL, (run, ...groups: (string | undefined)[]) => {
      const css = groups.slice(0, 3).find((group) => group !== undefined);
      if (css !== undefined)
        return css + fingerprint(run.replace(/^url\(\s*(?:\\"|')?/i, ""));
      const host = run.indexOf("//");
      const tail = host < 0 ? -1 : run.slice(host).search(/[?#]/);
      const cut = tail < 0 ? run.search(PARAMETER) : host + tail;
      return cut < 0 ? run : run.slice(0, cut);
    })
    .replace(RELATIVE_URL_TAIL, '$1"')
    .replaceAll(`${MARK}a=`, "#a=");
}

/** A stylesheet's own addresses are relative to it, which a replay cannot tell. */
function absoluteCss(css: string, base: string): string {
  return css.replace(/url\(([^()]*)\)/gi, (whole, inner: string) => {
    const url = inner.trim().replace(/^(["'])(.*)\1$/s, "$2");
    if (!url || /^(?:data:|#)/i.test(url)) return whole;
    try {
      return `url("${new URL(url, base).href}")`;
    } catch {
      return whole;
    }
  });
}

/** rrweb already copies a stylesheet from the page's own site. */
function wanted(
  type: string,
  url: string,
  page: string,
): type is RecordedAsset["type"] {
  if (!ASSET_TYPES.has(type) || !/^https?:/.test(url)) return false;
  return type !== "Stylesheet" || originOf(url) !== originOf(page);
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** The type comes from the bytes: a site can label a file anything. */
function dataUrl(bytes: Buffer, type: "Image" | "Font"): string {
  const head = bytes.subarray(0, 12).toString("latin1");
  const mime =
    type === "Font"
      ? "font/woff2"
      : head.startsWith("\x89PNG")
        ? "image/png"
        : head.startsWith("GIF8")
          ? "image/gif"
          : head.startsWith("\xff\xd8")
            ? "image/jpeg"
            : head.startsWith("RIFF")
              ? "image/webp"
              : head.slice(4, 8) === "ftyp"
                ? "image/avif"
                : head.startsWith("\0\0\x01\0")
                  ? "image/x-icon"
                  : "image/svg+xml";
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

let recorderSource: Promise<string> | undefined;

function loadRecorder(): Promise<string> {
  recorderSource ??= readFile(
    join(dirname(require.resolve("@rrweb/record")), "../umd/record.min.js"),
    "utf8",
  );
  return recorderSource;
}

function pageRecorder(source: string, maskText: boolean): string {
  const options = JSON.stringify({
    maskAllInputs: true,
    ...(maskText ? { maskTextSelector: "*" } : {}),
  });
  return `(() => {
  if (window !== window.top || globalThis.__introspectionRecorder) return;
  // Null in an isolated world, where rrweb reads it for every element. Each read
  // throws, which makes a snapshot of a large page about ten times slower.
  if (!globalThis.customElements)
    Object.defineProperty(globalThis, "customElements", { value: { get() {} } });
  ${source};
  const { record } = globalThis.rrwebRecord;
  const send = globalThis.${BINDING};
  const stop = record({ ...${options}, emit: (e) => send(JSON.stringify(e)) });
  globalThis.__introspectionRecorder = {
    stop: () => {
      stop();
      delete globalThis.__introspectionRecorder;
    },
    snapshot: () => record.takeFullSnapshot(true),
  };
})()`;
}

/**
 * Records what a browser's pages show, by running rrweb in each tab and
 * reading its events over CDP. rrweb runs in its own JavaScript world, so the
 * page can neither call the binding nor see that it is there.
 */
export class Recorder implements Recording {
  private lines: string[] = [];
  private times: number[] = [];
  /** Bytes held, of which `delivering` are in a chunk being stored. */
  private buffered = 0;
  private delivering = 0;
  private seq = 0;
  private stopped = false;
  private delivery: Promise<void> = Promise.resolve();
  private readonly tabs = new Map<string, TabState>();
  private readonly fingerprint = fingerprints();
  /** Files being fetched by the page, by request. A redirect keeps the first address. */
  private readonly requests = new Map<string, AssetRequest>();
  /** Addresses of the files held already. */
  private readonly assets = new Set<string>();
  private assetBytes = 0;
  private readonly reading = new Set<Promise<void>>();
  private readonly timer: NodeJS.Timeout | undefined;
  private readonly maxBufferBytes: number;
  private readonly off: () => void;

  private constructor(
    private readonly cdp: CdpConnection,
    private readonly script: string,
    private readonly options: RecordingOptions,
  ) {
    this.off = cdp.on((event) => this.onCdpEvent(event));
    this.maxBufferBytes = options.maxBufferBytes ?? 16 * 1024 * 1024;
    if (options.flushMs !== undefined) {
      this.timer = setInterval(() => void this.flush(), options.flushMs);
      this.timer.unref();
    }
  }

  static async create(
    cdp: CdpConnection,
    options: RecordingOptions,
  ): Promise<Recorder> {
    const source = await loadRecorder();
    return new Recorder(
      cdp,
      pageRecorder(source, options.maskText ?? false),
      options,
    );
  }

  /** Records `tab` from its current page or the one it loads next. Never throws: a tab can close at any time. */
  async add(
    tab: RecordedTab,
    from: "this-page" | "next-page" = "this-page",
  ): Promise<void> {
    if (this.stopped || this.tabs.has(tab.sessionId)) return;
    const state: TabState = {
      ...tab,
      broken: false,
      waiting: from === "next-page",
    };
    this.tabs.set(tab.sessionId, state);
    try {
      await this.cdp.send(
        "Runtime.addBinding",
        { name: BINDING, executionContextName: WORLD },
        tab.sessionId,
      );
      const { identifier } = await this.cdp.send<{ identifier: string }>(
        "Page.addScriptToEvaluateOnNewDocument",
        {
          source: this.script,
          worldName: WORLD,
          runImmediately: from === "this-page",
        },
        tab.sessionId,
      );
      state.script = identifier;
      if (!this.options.maskText) await this.watchAssets(state);
    } catch (err) {
      this.tabs.delete(tab.sessionId);
      this.options.onError(
        new Error(
          `tab ${tab.targetId} is not recorded: ${(err as Error).message}`,
        ),
      );
    }
  }

  /** From here on by what the page loads; until now by what it holds. */
  private async watchAssets(tab: TabState): Promise<void> {
    await this.cdp.send("Network.enable", {}, tab.sessionId);
    if (tab.waiting) return;
    const { frameTree } = await this.cdp.send<{
      frameTree: {
        frame: { id: string; url: string };
        resources: { url: string; type: string }[];
      };
    }>("Page.getResourceTree", {}, tab.sessionId);
    const { frame, resources } = frameTree;
    for (const { url, type } of resources) {
      if (!wanted(type, url, frame.url)) continue;
      this.keep(
        { url, type },
        async () => {
          const { content, base64Encoded } = await this.cdp.send<{
            content: string;
            base64Encoded: boolean;
          }>(
            "Page.getResourceContent",
            { frameId: frame.id, url },
            tab.sessionId,
          );
          return { body: content, base64Encoded };
        },
        tab,
      );
    }
  }

  private onNetwork({ method, params, sessionId }: CdpEvent): void {
    const tab = this.tabs.get(sessionId ?? "");
    if (!tab || this.stopped) return;
    const id = `${sessionId}:${params.requestId as string}`;
    if (method === "Network.requestWillBeSent") {
      const { url } = params.request as { url: string };
      const type = params.type as string;
      if (
        !tab.waiting &&
        !this.requests.has(id) &&
        wanted(type, url, params.documentURL as string)
      )
        this.requests.set(id, { url, type });
      return;
    }
    const request = this.requests.get(id);
    if (!request) return;
    if (method === "Network.loadingFailed") this.requests.delete(id);
    if (method !== "Network.loadingFinished") return;
    this.requests.delete(id);
    this.keep(
      request,
      () =>
        this.cdp.send(
          "Network.getResponseBody",
          { requestId: params.requestId },
          tab.sessionId,
        ),
      tab,
    );
  }

  /** Holds a file once. One that cannot be read is a gap in the replay, no more. */
  private keep(
    { url, type }: AssetRequest,
    read: () => Promise<{ body: string; base64Encoded: boolean }>,
    tab: RecordedTab,
  ): void {
    const address = stripUrls(JSON.stringify({ src: url }), this.fingerprint);
    if (this.assets.has(address)) return;
    this.assets.add(address);
    const reading = read()
      .then(({ body, base64Encoded }) => {
        const bytes = Buffer.from(body, base64Encoded ? "base64" : "utf8");
        if (
          bytes.length === 0 ||
          bytes.length > MAX_ASSET_BYTES ||
          this.assetBytes + bytes.length > MAX_ASSETS_BYTES
        )
          return;
        const held =
          type === "Stylesheet"
            ? stripUrls(
                JSON.stringify(absoluteCss(bytes.toString("utf8"), url)),
                this.fingerprint,
              )
            : JSON.stringify(dataUrl(bytes, type));
        const timestamp = this.times.at(-1) ?? Date.now();
        const { src } = JSON.parse(address) as { src: string };
        const payload = `{"url":${JSON.stringify(src)},"type":"${type}","body":${held}}`;
        const line = `{"tab_id":${JSON.stringify(tab.targetId)},"event":{"type":${CUSTOM},"timestamp":${timestamp},"data":{"tag":"${ASSET_TAG}","payload":${payload}}}}`;
        if (this.buffered + line.length > this.maxBufferBytes) return;
        this.assetBytes += bytes.length;
        this.push(line, timestamp);
      })
      .catch(() => {
        this.assets.delete(address);
      })
      .finally(() => this.reading.delete(reading));
    this.reading.add(reading);
  }

  private push(line: string, timestamp: number): void {
    this.lines.push(line);
    this.times.push(timestamp);
    this.buffered += line.length;
    if (this.buffered - this.delivering > this.maxBufferBytes / 2)
      void this.flush();
  }

  async stop(): Promise<void> {
    if (this.stopped) return this.delivery;
    this.stopped = true;
    clearInterval(this.timer);
    await Promise.all(
      [...this.tabs.values()].map(async (tab) => {
        // A tab that closed or crashed has nothing left to stop.
        await this.cdp
          .send(
            "Page.removeScriptToEvaluateOnNewDocument",
            { identifier: tab.script },
            tab.sessionId,
          )
          .catch(() => undefined);
        await this.inPage(tab, "stop").catch(() => undefined);
      }),
    );
    await Promise.all(this.reading);
    if (!this.options.maskText)
      await Promise.all(
        [...this.tabs.values()].map((tab) =>
          this.cdp
            .send("Network.disable", {}, tab.sessionId)
            .catch(() => undefined),
        ),
      );
    this.off();
    await this.flush();
  }

  private onCdpEvent(event: CdpEvent): void {
    const { method, params, sessionId } = event;
    if (method.startsWith("Network.")) return this.onNetwork(event);
    const tab = this.tabs.get(sessionId ?? "");
    if (!tab) return;
    if (method === "Page.frameNavigated") {
      const { parentId } = params.frame as { parentId?: string };
      if (!parentId) tab.waiting = false;
      return;
    }
    if (method !== "Runtime.bindingCalled" || params.name !== BINDING) return;
    if (tab.waiting) return;
    const raw = params.payload as string;
    const { type, timestamp } = JSON.parse(raw) as RecordedEvent;
    // A page's own address names no file, and a viewer reads it.
    const payload = stripUrls(raw, type === META ? () => "" : this.fingerprint);
    // A new page starts with its own snapshot, so it plays without the old one.
    if (type === META) tab.broken = false;
    if (tab.broken) return;
    if (this.buffered + payload.length > this.maxBufferBytes) {
      tab.broken = true;
      this.options.onError(
        new Error(`recording buffer full; tab ${tab.targetId} has a gap`),
      );
      return;
    }
    this.push(
      `{"tab_id":${JSON.stringify(tab.targetId)},"event":${payload}}`,
      timestamp,
    );
  }

  flush(): Promise<void> {
    if (this.lines.length === 0) return this.delivery;
    const { lines, times, buffered: pending } = this;
    const bytes = pending - this.delivering;
    this.lines = [];
    this.times = [];
    this.delivering += bytes;
    const seq = this.seq++;
    this.delivery = this.delivery.then(async () => {
      try {
        await this.options.onChunk({
          seq,
          started_at: times[0]!,
          ended_at: times.at(-1)!,
          events: lines.length,
          data: await compress(lines.join("\n") + "\n"),
        });
      } catch (err) {
        for (const tab of this.tabs.values()) tab.broken = true;
        // What it held may be loaded again.
        this.assets.clear();
        this.options.onError(
          new Error(`recording chunk ${seq} was lost`, { cause: err }),
        );
      }
      this.buffered -= bytes;
      this.delivering -= bytes;
      if (!this.stopped) await this.mend();
    });
    return this.delivery;
  }

  /** Starts each broken tab's stream again from a snapshot of its page. */
  private async mend(): Promise<void> {
    for (const tab of this.tabs.values()) {
      // Failing means the page went away; its next one snapshots itself.
      if (tab.broken) await this.inPage(tab, "snapshot").catch(() => undefined);
    }
  }

  private async inPage(tab: TabState, fn: "stop" | "snapshot"): Promise<void> {
    const { frameTree } = await this.cdp.send<{
      frameTree: { frame: { id: string } };
    }>("Page.getFrameTree", {}, tab.sessionId);
    // Asking for a world that exists returns it, with its current context.
    const { executionContextId } = await this.cdp.send<{
      executionContextId: number;
    }>(
      "Page.createIsolatedWorld",
      { frameId: frameTree.frame.id, worldName: WORLD },
      tab.sessionId,
    );
    await this.cdp.send(
      "Runtime.evaluate",
      {
        expression: `globalThis.__introspectionRecorder?.${fn}()`,
        contextId: executionContextId,
      },
      tab.sessionId,
    );
  }
}
