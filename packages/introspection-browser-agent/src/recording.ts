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
  /** Replaces page text with asterisks too. Input values always are. */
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

interface TabState extends RecordedTab {
  /** The injected script, to remove when recording stops. */
  script?: string;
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

/** Drops what can carry a credential from every URL in an event's JSON. */
function stripUrls(json: string): string {
  return json
    .replace(WHOLE_URL, '"$1"')
    .replace(EMBEDDED_URL, (run, ...groups: (string | undefined)[]) => {
      const css = groups.slice(0, 3).find((group) => group !== undefined);
      if (css !== undefined) return css;
      const host = run.indexOf("//");
      const tail = host < 0 ? -1 : run.slice(host).search(/[?#]/);
      const cut = tail < 0 ? run.search(PARAMETER) : host + tail;
      return cut < 0 ? run : run.slice(0, cut);
    })
    .replace(RELATIVE_URL_TAIL, '$1"');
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

  /** Records `tab` from now on, its current page included. Never throws: a tab can close at any time. */
  async add(tab: RecordedTab): Promise<void> {
    if (this.stopped || this.tabs.has(tab.sessionId)) return;
    const state: TabState = { ...tab, broken: false };
    this.tabs.set(tab.sessionId, state);
    try {
      await this.cdp.send(
        "Runtime.addBinding",
        { name: BINDING, executionContextName: WORLD },
        tab.sessionId,
      );
      const { identifier } = await this.cdp.send<{ identifier: string }>(
        "Page.addScriptToEvaluateOnNewDocument",
        { source: this.script, worldName: WORLD, runImmediately: true },
        tab.sessionId,
      );
      state.script = identifier;
    } catch (err) {
      this.tabs.delete(tab.sessionId);
      this.options.onError(
        new Error(
          `tab ${tab.targetId} is not recorded: ${(err as Error).message}`,
        ),
      );
    }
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
    this.off();
    await this.flush();
  }

  private onCdpEvent({ method, params, sessionId }: CdpEvent): void {
    if (method !== "Runtime.bindingCalled" || params.name !== BINDING) return;
    const tab = this.tabs.get(sessionId ?? "");
    if (!tab) return;
    const payload = stripUrls(params.payload as string);
    const { type, timestamp } = JSON.parse(payload) as RecordedEvent;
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
    this.lines.push(
      `{"tab_id":${JSON.stringify(tab.targetId)},"event":${payload}}`,
    );
    this.times.push(timestamp);
    this.buffered += payload.length;
    if (this.buffered - this.delivering > this.maxBufferBytes / 2)
      void this.flush();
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
