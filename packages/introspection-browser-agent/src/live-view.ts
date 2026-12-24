import { CdpConnection, type CdpConnectOptions } from "./cdp.js";

/**
 * What crosses between a person's page and the browser it shows them. The page
 * never gets CDP, which could read every cookie: only these messages.
 */

/**
 * Coordinates run from 0 to 1 across the frame, whatever size it is drawn at.
 * @internal Exported for tests only.
 */
export type LiveViewInput =
  | {
      type: "pointer";
      action: "down" | "up" | "move";
      x: number;
      y: number;
      button: "none" | "left" | "middle" | "right";
      clicks: number;
    }
  | { type: "wheel"; x: number; y: number; dx: number; dy: number }
  | {
      type: "key";
      action: "down" | "up";
      key: string;
      code: string;
      key_code: number;
      modifiers: number;
    }
  | { type: "text"; text: string }
  | { type: "resize"; width: number; height: number };

/** @internal Exported for tests only. */
export type LiveViewOutput =
  /** A base64 JPEG of the page. */
  | { type: "frame"; data: string }
  /** The address to show, with no query. Someone only watching gets the site alone. */
  | { type: "page"; url: string }
  | { type: "closed" };

export interface LiveViewOptions extends CdpConnectOptions {
  /** May return a promise: the next frame waits for it, so a slow reader never falls behind. */
  send: (message: LiveViewOutput) => void | Promise<void>;
  /**
   * Lets the person use the browser, and fits the page to their view. Without
   * it nothing about the browser changes, so an agent can be watched at work.
   */
  control?: boolean;
  /** Opened first, with `control`: the site's sign-in page. */
  url?: string;
  /** The widest a frame may be while watching. Default 1280. */
  maxWidth?: number;
  /** The least time between frames, for a small preview. Default 0. */
  frameIntervalMs?: number;
  onError?: (error: Error) => void;
}

export interface LiveView {
  /** Takes one message from the person's page, which is untrusted. */
  receive(message: unknown): void;
  /** Stops showing the browser, which keeps running. */
  close(): void;
}

const MAX_TEXT = 4_096;
/** CDP's code for a tab that is no longer attached. */
const SESSION_GONE = -32001;
const TAB_AGE_TIMEOUT_MS = 1_000;
const BUTTONS = { none: 0, left: 1, right: 2, middle: 4 } as const;

function number(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error("live view: a number was expected");
  return Math.min(max, Math.max(min, value));
}

function text(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length > max)
    throw new Error("live view: short text was expected");
  return value;
}

/**
 * What a viewer is told of a page's address. Its query, fragment and login part
 * never leave: they can carry a credential, and so can the path, which only
 * the person signing in needs.
 */
function shownAddress(address: string, control: boolean): string {
  if (!URL.canParse(address)) return "about:blank";
  const { protocol, host, pathname } = new URL(address);
  if (protocol !== "https:" && protocol !== "http:") return "about:blank";
  return `${protocol}//${host}${control ? pathname : "/"}`;
}

/**
 * Shows a browser to a person as images, and with `control` takes their mouse,
 * keys and text. The newest tab is shown, so a single sign-on pop-up takes the
 * page's place until it closes.
 */
export async function openLiveView(
  endpoint: string,
  options: LiveViewOptions,
): Promise<LiveView> {
  const { control = false, maxWidth = 1_280, frameIntervalMs = 0 } = options;
  if (options.url && !control)
    throw new Error("live view: opening a page needs control");
  const cdp = await CdpConnection.connect(endpoint, options);
  /** Tabs in the order they opened; the last one is shown. */
  const tabs: {
    targetId: string;
    sessionId: string;
    gone: Promise<void>;
    leave: () => void;
  }[] = [];
  let size = { width: 1024, height: 768 };
  let shown: string | undefined;
  let closed = false;
  // One at a time and in order, so keys arrive as they were typed.
  let queue: Promise<unknown> = Promise.resolve();
  const failed = (err: unknown) => {
    if (!closed) options.onError?.(err as Error);
  };
  const send = async (message: LiveViewOutput) => options.send(message);
  const inOrder = (work: () => Promise<unknown>) => {
    queue = queue.then(work).catch(failed);
    return queue;
  };

  const fit = (sessionId: string) =>
    cdp.send(
      "Emulation.setDeviceMetricsOverride",
      // 0 keeps the scale Chromium was started with, which a screencast needs to be sharp.
      { ...size, deviceScaleFactor: 0, mobile: false },
      sessionId,
    );
  const cast = (sessionId: string) =>
    cdp.send(
      "Page.startScreencast",
      {
        format: "jpeg",
        quality: 80,
        ...(control ? {} : { maxWidth, maxHeight: maxWidth }),
      },
      sessionId,
    );
  const show = async (sessionId: string | undefined) => {
    if (shown === sessionId) return;
    const before = shown;
    shown = sessionId;
    if (before && tabs.some((tab) => tab.sessionId === before))
      await cdp.send("Page.stopScreencast", {}, before);
    if (!sessionId) return;
    if (control) {
      await cdp.send("Page.bringToFront", {}, sessionId);
      await fit(sessionId);
    }
    await cast(sessionId);
    const { frameTree } = await cdp.send<{
      frameTree: { frame: { url: string } };
    }>("Page.getFrameTree", {}, sessionId);
    await send({
      type: "page",
      url: shownAddress(frameTree.frame.url, control),
    });
  };
  const attach = async (targetId: string) => {
    if (tabs.some((tab) => tab.targetId === targetId)) return;
    const { sessionId } = await cdp.send<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId, flatten: true },
    );
    let leave = () => {};
    const gone = new Promise<void>((resolve) => (leave = resolve));
    tabs.push({ targetId, sessionId, gone, leave });
    await cdp.send("Page.enable", {}, sessionId);
    await show(sessionId);
  };

  /** Oldest page first. Chrome lists its tabs in no order, so each is asked when its page loaded. */
  const byAge = async (targetIds: string[]) => {
    if (targetIds.length < 2) return targetIds;
    const loadedAt = async (targetId: string) => {
      const { sessionId } = await cdp.send<{ sessionId: string }>(
        "Target.attachToTarget",
        { targetId, flatten: true },
      );
      const asked = cdp.send<{ result: { value?: unknown } }>(
        "Runtime.evaluate",
        { expression: "performance.timeOrigin", returnByValue: true },
        sessionId,
      );
      try {
        // A page that is busy, or waits on a dialog, does not answer.
        const answer = await Promise.race([
          asked,
          new Promise<undefined>((resolve) =>
            setTimeout(resolve, TAB_AGE_TIMEOUT_MS),
          ),
        ]);
        return Number(answer?.result.value) || Infinity;
      } finally {
        asked.catch(() => undefined);
        void cdp
          .send("Target.detachFromTarget", { sessionId })
          .catch(() => undefined);
      }
    };
    const ages = await Promise.all(
      targetIds.map(async (targetId) => ({
        targetId,
        // One that closed meanwhile sorts first, and attaching to it does nothing.
        at: await loadedAt(targetId).catch(() => 0),
      })),
    );
    return ages
      .sort((a, b) => (a.at === b.at ? 0 : a.at - b.at))
      .map(({ targetId }) => targetId);
  };

  const off = cdp.on(({ method, params, sessionId }) => {
    if (closed) return;
    if (method === "Page.screencastFrame") {
      // Chrome sends the next frame only once this one is answered.
      const answer = async () => {
        if (sessionId === shown)
          await send({ type: "frame", data: params.data as string });
        if (frameIntervalMs > 0)
          await new Promise((resolve) => setTimeout(resolve, frameIntervalMs));
        if (closed || !tabs.some((tab) => tab.sessionId === sessionId)) return;
        await cdp.send(
          "Page.screencastFrameAck",
          { sessionId: params.sessionId },
          sessionId,
        );
      };
      answer().catch((err: { code?: number }) => {
        // The tab closed before its last frame was answered.
        if (err.code !== SESSION_GONE) failed(err);
      });
    } else if (method === "Page.frameNavigated" && sessionId === shown) {
      const { url, parentId } = params.frame as {
        url: string;
        parentId?: string;
      };
      if (!parentId)
        send({ type: "page", url: shownAddress(url, control) }).catch(failed);
    } else if (control && method === "Page.javascriptDialogOpening") {
      // A dialog is not in the picture, and the page waits until it is answered.
      void cdp
        .send(
          "Page.handleJavaScriptDialog",
          { accept: params.type === "alert" || params.type === "beforeunload" },
          sessionId,
        )
        .catch(failed);
    } else if (method === "Target.targetCreated") {
      const { targetId, type, openerId } = params.targetInfo as {
        targetId: string;
        type: string;
        openerId?: string;
      };
      if (type === "page" && (openerId || !control))
        void inOrder(() => attach(targetId));
    } else if (method === "Target.targetDestroyed") {
      const at = tabs.findIndex((tab) => tab.targetId === params.targetId);
      if (at < 0) return;
      tabs.splice(at, 1)[0]!.leave();
      void inOrder(() => show(tabs.at(-1)?.sessionId));
    }
  });

  const input = async (message: LiveViewInput) => {
    if (!control) throw new Error("live view: this view is only for watching");
    const tab = tabs.find(({ sessionId }) => sessionId === shown);
    if (!tab) return;
    const { sessionId } = tab;
    // A click can close its own window, and Chrome then never answers it.
    const act = (method: string, params: Record<string, unknown>) =>
      Promise.race([cdp.send(method, params, sessionId), tab.gone]);
    switch (message.type) {
      case "pointer": {
        if (!["down", "up", "move"].includes(message.action))
          throw new Error("live view: unknown pointer action");
        if (!Object.hasOwn(BUTTONS, message.button))
          throw new Error("live view: unknown button");
        return act("Input.dispatchMouseEvent", {
          type: {
            down: "mousePressed",
            up: "mouseReleased",
            move: "mouseMoved",
          }[message.action],
          x: number(message.x, 0, 1) * size.width,
          y: number(message.y, 0, 1) * size.height,
          button: message.button,
          buttons: message.action === "up" ? 0 : BUTTONS[message.button],
          clickCount: number(message.clicks, 0, 3),
        });
      }
      case "wheel":
        return act("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: number(message.x, 0, 1) * size.width,
          y: number(message.y, 0, 1) * size.height,
          deltaX: number(message.dx, -5_000, 5_000),
          deltaY: number(message.dy, -5_000, 5_000),
        });
      case "key": {
        const key = text(message.key, 32);
        const down = message.action === "down";
        const modifiers = number(message.modifiers, 0, 15);
        // Ctrl or Command with A, as the person's own machine spells it.
        const selectAll = key.toLowerCase() === "a" && (modifiers & 6) !== 0;
        return act("Input.dispatchKeyEvent", {
          type: down ? (key === "Enter" ? "keyDown" : "rawKeyDown") : "keyUp",
          key,
          code: text(message.code, 32),
          windowsVirtualKeyCode: number(message.key_code, 0, 255),
          modifiers,
          ...(down && key === "Enter" ? { text: "\r" } : {}),
          ...(down && selectAll ? { commands: ["selectAll"] } : {}),
        });
      }
      case "text": {
        const typed = text(message.text, MAX_TEXT);
        // One character is a key press, which some sign-in pages listen for.
        if ([...typed].length !== 1)
          return act("Input.insertText", { text: typed });
        await act("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: typed,
          text: typed,
        });
        return act("Input.dispatchKeyEvent", { type: "keyUp", key: typed });
      }
      case "resize":
        size = {
          width: Math.round(number(message.width, 320, 1_920)),
          height: Math.round(number(message.height, 240, 1_200)),
        };
        await fit(sessionId);
        // A running screencast keeps the size it started at.
        await cdp.send("Page.stopScreencast", {}, sessionId);
        return cast(sessionId);
      default:
        throw new Error("live view: unknown message");
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    off();
    cdp.close();
    void send({ type: "closed" }).catch(() => undefined);
  };
  try {
    const { targetInfos } = await cdp.send<{
      targetInfos: { targetId: string; type: string }[];
    }>("Target.getTargets");
    const pages = targetInfos.filter((target) => target.type === "page");
    if (pages.length === 0 && control)
      pages.push({
        type: "page",
        ...(await cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
        })),
      });
    // The last one attached is shown.
    const targetIds = await byAge(pages.map(({ targetId }) => targetId));
    for (const targetId of control ? targetIds.slice(-1) : targetIds)
      await inOrder(() => attach(targetId));
    // Announces the tabs already open too, so only once those are attached.
    await cdp.send("Target.setDiscoverTargets", { discover: true });
    if (options.url) {
      const { errorText } = await cdp.send<{ errorText?: string }>(
        "Page.navigate",
        { url: options.url },
        shown,
      );
      if (errorText)
        throw new Error(`could not open the sign-in page: ${errorText}`);
    }
  } catch (err) {
    off();
    cdp.close();
    throw err;
  }
  return {
    receive: (message) => void inOrder(() => input(message as LiveViewInput)),
    close,
  };
}
