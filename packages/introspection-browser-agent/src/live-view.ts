import type { LiveViewInput, LiveViewOutput } from "@introspection-sdk/types";
import { CdpConnection, type CdpConnectOptions } from "./cdp.js";

export interface LiveViewOptions extends CdpConnectOptions {
  send: (message: LiveViewOutput) => void;
  /** Opened first: the site's sign-in page. */
  url?: string;
  onError?: (error: Error) => void;
}

export interface LiveView {
  /** Takes one message from the person's page, which is untrusted. */
  receive(message: unknown): void;
  /** Stops showing the browser, which keeps running. */
  close(): void;
}

const MAX_TEXT = 4_096;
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
 * Shows a browser to a person and takes their input: the page as images one
 * way, and mouse, keys and text the other. A window the page opens, such as a
 * single sign-on pop-up, takes its place until it closes.
 */
export async function openLiveView(
  endpoint: string,
  options: LiveViewOptions,
): Promise<LiveView> {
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
  const inOrder = (work: () => Promise<unknown>) => {
    queue = queue.then(work).catch((err: unknown) => {
      if (!closed) options.onError?.(err as Error);
    });
    return queue;
  };

  const fit = (sessionId: string) =>
    cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { ...size, deviceScaleFactor: 1, mobile: false },
      sessionId,
    );
  const cast = (sessionId: string) =>
    cdp.send(
      "Page.startScreencast",
      { format: "jpeg", quality: 80, everyNthFrame: 1 },
      sessionId,
    );
  const show = async (sessionId: string | undefined) => {
    if (shown === sessionId) return;
    const before = shown;
    shown = sessionId;
    if (before && tabs.some((tab) => tab.sessionId === before))
      await cdp.send("Page.stopScreencast", {}, before);
    if (!sessionId) return;
    await cdp.send("Page.bringToFront", {}, sessionId);
    await fit(sessionId);
    await cast(sessionId);
    const { frameTree } = await cdp.send<{
      frameTree: { frame: { url: string } };
    }>("Page.getFrameTree", {}, sessionId);
    options.send({ type: "page", url: frameTree.frame.url });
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

  const off = cdp.on(({ method, params, sessionId }) => {
    if (closed) return;
    if (method === "Page.screencastFrame") {
      if (sessionId === shown)
        options.send({ type: "frame", data: params.data as string });
      cdp
        .send(
          "Page.screencastFrameAck",
          { sessionId: params.sessionId },
          sessionId,
        )
        // The tab closed between the frame and its answer.
        .catch(() => undefined);
    } else if (method === "Page.frameNavigated" && sessionId === shown) {
      const { url, parentId } = params.frame as {
        url: string;
        parentId?: string;
      };
      if (!parentId) options.send({ type: "page", url });
    } else if (method === "Page.javascriptDialogOpening") {
      // A dialog is not in the picture, and the page waits until it is answered.
      void cdp
        .send(
          "Page.handleJavaScriptDialog",
          { accept: params.type === "alert" || params.type === "beforeunload" },
          sessionId,
        )
        .catch((err: unknown) => options.onError?.(err as Error));
    } else if (method === "Target.targetCreated") {
      const { targetId, type, openerId } = params.targetInfo as {
        targetId: string;
        type: string;
        openerId?: string;
      };
      if (type === "page" && openerId) void inOrder(() => attach(targetId));
    } else if (method === "Target.targetDestroyed") {
      const at = tabs.findIndex((tab) => tab.targetId === params.targetId);
      if (at < 0) return;
      tabs.splice(at, 1)[0]!.leave();
      void inOrder(() => show(tabs.at(-1)?.sessionId));
    }
  });

  const input = async (message: LiveViewInput) => {
    const tab = tabs.find(({ sessionId }) => sessionId === shown);
    if (!tab) return;
    const { sessionId } = tab;
    // A click can close its own window, and Chrome then never answers it.
    const send = (method: string, params: Record<string, unknown>) =>
      Promise.race([cdp.send(method, params, sessionId), tab.gone]);
    switch (message.type) {
      case "pointer": {
        if (!["down", "up", "move"].includes(message.action))
          throw new Error("live view: unknown pointer action");
        if (!Object.hasOwn(BUTTONS, message.button))
          throw new Error("live view: unknown button");
        return send("Input.dispatchMouseEvent", {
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
        return send("Input.dispatchMouseEvent", {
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
        return send("Input.dispatchKeyEvent", {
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
          return send("Input.insertText", { text: typed });
        await send("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: typed,
          text: typed,
        });
        return send("Input.dispatchKeyEvent", { type: "keyUp", key: typed });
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
    options.send({ type: "closed" });
  };
  try {
    await cdp.send("Target.setDiscoverTargets", { discover: true });
    const { targetInfos } = await cdp.send<{
      targetInfos: { targetId: string; type: string }[];
    }>("Target.getTargets");
    const page =
      targetInfos.find((target) => target.type === "page")?.targetId ??
      (
        await cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
        })
      ).targetId;
    await attach(page);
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
