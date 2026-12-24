import { runDriverLadder, type RunOptions, type RunResult } from "./run.js";
import { hostAllowed, type BrowserSurface } from "./session.js";
import { BROWSER_COMMANDS, type BrowserCommand } from "./tool.js";
import {
  BrowserError,
  type BrowserErrorCode,
  type BrowserEvent,
  type Observation,
  type Screenshot,
  type TabInfo,
} from "./types.js";

/**
 * A browser's commands for a caller that must not hold the browser itself: CDP
 * hands every cookie to whoever connects, and these do not. Adding one is a
 * security decision: nothing here may return a cookie, storage or a request
 * header, run the caller's script, or read a local file.
 */
export type BrowserServiceReply = { events: BrowserEvent[] } & (
  { result: unknown } | { error: { code: string; message: string } }
);

type Args = Record<string, unknown>;

const invalid = (message: string) =>
  new BrowserError("invalid_argument", message);

function optional<T>(
  args: Args,
  key: string,
  type: "string" | "number" | "boolean",
): T | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== type) throw invalid(`${key} must be a ${type}`);
  return value as T;
}

function required<T>(
  args: Args,
  key: string,
  type: "string" | "number" | "boolean",
): T {
  const value = optional<T>(args, key, type);
  if (value === undefined) throw invalid(`${key} is required`);
  return value;
}

function oneOf<T extends string>(
  args: Args,
  key: string,
  values: readonly T[],
): T {
  const value = args[key];
  if (!values.includes(value as T))
    throw invalid(`${key} must be one of ${values.join(", ")}`);
  return value as T;
}

type Handler = (session: BrowserSurface, args: Args) => Promise<unknown>;

const tab = (args: Args) => ({
  tab_id: optional<string>(args, "tab_id", "string"),
});

const HANDLERS: Record<string, Handler> = {
  tabs: (session) => session.tabList(),
  observe: (session, args) =>
    session.observe({
      ...tab(args),
      cursor: optional(args, "cursor", "number"),
      limit: optional(args, "limit", "number"),
      screenshot: optional(args, "screenshot", "boolean"),
      ...(args.scope === undefined
        ? {}
        : {
            scope: oneOf<"page" | "viewport">(args, "scope", [
              "page",
              "viewport",
            ]),
          }),
    }),
  // No upload: its files are paths on the machine the browser runs on.
  act: (session, args) =>
    session.act({
      ...tab(args),
      element: required(args, "element", "string"),
      action: oneOf(args, "action", ["click", "type", "select"]),
      text: optional(args, "text", "string"),
      value: optional(args, "value", "string"),
    }),
  click_at: (session, args) =>
    session.clickAt({
      ...tab(args),
      x: required(args, "x", "number"),
      y: required(args, "y", "number"),
    }),
  press: (session, args) => {
    const { keys } = args;
    if (!Array.isArray(keys) || keys.some((key) => typeof key !== "string"))
      throw invalid("keys must be a list of strings");
    return session.press({ ...tab(args), keys: keys as string[] });
  },
  scroll: (session, args) =>
    session.scroll({
      ...tab(args),
      direction: oneOf(args, "direction", ["up", "down"]),
    }),
  navigate: (session, args) => {
    const url = required<string>(args, "url", "string");
    // `javascript:`, `file:`, `view-source:` and `chrome:` reach what a page cannot.
    if (!/^https?:$/.test(URL.parse(url)?.protocol ?? ""))
      throw new BrowserError(
        "blocked_navigation",
        "only http and https addresses can be opened",
      );
    return session.navigate({ ...tab(args), url });
  },
  screenshot: (session, args) => session.screenshot(tab(args)),
};

/**
 * What each command of the `browser` tool sends. `run` chooses its actions on
 * the caller's side, so allowing it allows every action it can take.
 */
const SENDS: Record<BrowserCommand, readonly string[]> = {
  tabs: [],
  observe: ["observe"],
  act: ["act", "click_at"],
  press: ["press"],
  scroll: ["scroll"],
  navigate: ["navigate"],
  screenshot: ["screenshot"],
  run: ["observe", "act", "click_at", "press", "scroll", "navigate"],
};

export interface BrowserServiceOptions {
  /** The `browser` tool commands the caller may use; all of them when omitted. */
  commands?: readonly BrowserCommand[];
}

/** Answers a `RemoteBrowserSession`, beside the browser and away from its caller. */
export class BrowserService {
  private events: BrowserEvent[] = [];
  /** `tabs` is always here: a session starts with it, and checks domains by it. */
  private readonly allowed: ReadonlySet<string>;

  constructor(
    private readonly session: BrowserSurface,
    { commands = BROWSER_COMMANDS }: BrowserServiceOptions = {},
  ) {
    for (const command of commands)
      if (!Object.hasOwn(SENDS, command))
        throw invalid(`unknown browser command ${command}`);
    this.allowed = new Set(["tabs", ...commands.flatMap((c) => SENDS[c])]);
    session.onEvent((event) => {
      this.events.push(event);
      // The newest are what a caller acts on, and one may never come back for them.
      if (this.events.length > 200) this.events.shift();
    });
  }

  /** Never throws: a failure is part of the reply, with no more than its message. */
  async handle(command: unknown, args: unknown): Promise<BrowserServiceReply> {
    try {
      const handler =
        typeof command === "string" && Object.hasOwn(HANDLERS, command)
          ? HANDLERS[command]
          : undefined;
      if (!handler)
        throw new BrowserError("not_allowed", "unknown browser command");
      if (!this.allowed.has(command as string))
        throw new BrowserError(
          "not_allowed",
          `${command as string} is not one of this browser's commands`,
        );
      const given = (args ?? {}) as Args;
      if (typeof given !== "object" || Array.isArray(given))
        throw invalid("args must be an object");
      if (command !== "tabs" && command !== "navigate")
        await this.refuseOutside(optional<string>(given, "tab_id", "string"));
      const result = await handler(this.session, given);
      return { result: result ?? null, events: this.take() };
    } catch (err) {
      const known = err instanceof BrowserError;
      return {
        error: {
          code: known ? err.code : "failed",
          message: (err as Error).message,
        },
        events: this.take(),
      };
    }
  }

  private async refuseOutside(tabId: string | undefined): Promise<void> {
    const at = (await this.session.tabList()).find((t) =>
      tabId === undefined ? t.active : t.tab_id === tabId,
    );
    if (at && !this.session.allows(at.url))
      throw new BrowserError("not_allowed", "the tab left the allowed domains");
  }

  private take(): BrowserEvent[] {
    const events = this.events;
    this.events = [];
    return events;
  }
}

export interface RemoteBrowserSessionOptions {
  allowedDomains?: string[];
  /** Sent with every command, such as an Authorization for the service. */
  headers?: Record<string, string>;
  fetch?: typeof fetch;
}

/** A browser reached through its service. `run`'s models are asked from here, so no key goes to the browser. */
export class RemoteBrowserSession implements BrowserSurface {
  private readonly listeners = new Set<(event: BrowserEvent) => void>();

  private constructor(
    private readonly endpoint: string,
    private readonly options: RemoteBrowserSessionOptions,
  ) {}

  /** Resolves once the browser answers. */
  static async connect(
    endpoint: string,
    options: RemoteBrowserSessionOptions = {},
  ): Promise<RemoteBrowserSession> {
    const session = new RemoteBrowserSession(endpoint, options);
    await session.tabList();
    return session;
  }

  private async send<T>(command: string, args: object = {}): Promise<T> {
    const response = await (this.options.fetch ?? fetch)(this.endpoint, {
      method: "POST",
      headers: { ...this.options.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ command, args }),
    });
    if (!response.ok)
      throw new Error(`the browser service answered ${response.status}`);
    const reply = (await response.json()) as BrowserServiceReply;
    // Before the result, so a caller that awaits it has already heard of them.
    for (const event of reply.events)
      for (const listener of this.listeners) listener(event);
    if ("error" in reply) {
      if (reply.error.code === "failed") throw new Error(reply.error.message);
      throw new BrowserError(
        reply.error.code as BrowserErrorCode,
        reply.error.message,
      );
    }
    return reply.result as T;
  }

  tabList = () => this.send<TabInfo[]>("tabs");
  observe: BrowserSurface["observe"] = (opts = {}) =>
    this.send<Observation>("observe", opts);
  act: BrowserSurface["act"] = (opts) => this.send("act", opts);
  clickAt: BrowserSurface["clickAt"] = (opts) => this.send("click_at", opts);
  press: BrowserSurface["press"] = (opts) => this.send("press", opts);
  scroll: BrowserSurface["scroll"] = (opts) => this.send("scroll", opts);
  navigate: BrowserSurface["navigate"] = (opts) =>
    this.send<TabInfo>("navigate", opts);
  screenshot: BrowserSurface["screenshot"] = (opts = {}) =>
    this.send<Screenshot>("screenshot", opts);

  run(options: RunOptions): Promise<RunResult> {
    return runDriverLadder(this, options);
  }

  allows(url: string): boolean {
    return (
      url === "" ||
      url === "about:blank" ||
      hostAllowed(url, this.options.allowedDomains)
    );
  }

  onEvent(listener: (event: BrowserEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The browser and its service keep running. */
  close(): void {
    this.listeners.clear();
  }
}
