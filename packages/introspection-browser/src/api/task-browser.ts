import type {
  LiveViewOutput,
  Task,
  TaskStatus,
} from "@introspection-sdk/types";
import { mountLiveView } from "./live-view.js";

export interface ShowTaskBrowserOptions {
  /** The site now showing, as an origin: a watcher is never told the page's address. */
  onPage?: (url: string) => void;
  /** Why there is no more to see. The view is empty and stays so; call `close` to remove it. */
  onEnded?: (reason: string) => void;
  /** Names the view for a screen reader. */
  label?: string;
}

export interface TaskBrowserView {
  /** Stops watching and removes the view. The browser keeps running. */
  close(): void;
}

/** What the client gives this module: a task's status, and the stream's address. */
export interface TaskBrowserSource {
  task(): Promise<Pick<Task, "status">>;
  streamUrl(width: number): string;
}

type TaskBrowserMessage =
  | LiveViewOutput
  /** The page its provider shows a hosted browser on. The address drives the browser: never keep or log it. */
  | { type: "hosted"; url: string; tab: string };

const RETRY_MS = 1_000;
const RESIZED_MS = 300;
const CLOSE_ABNORMAL = 1006;
const CLOSE_RECONNECT = 1012;
const CLOSE_NO_BROWSER = 4009;
const RETRIED = new Set([CLOSE_ABNORMAL, CLOSE_RECONNECT, CLOSE_NO_BROWSER]);
const OVER = new Set<TaskStatus>(["completed", "failed", "cancelled"]);

/** The picture's width: as sharp as this screen shows it, in steps so a drag does not reopen the stream. */
const pictureWidth = (container: HTMLElement) => {
  const pixels = container.clientWidth * (window.devicePixelRatio || 1);
  return Math.min(1_920, Math.max(160, Math.ceil(pixels / 160) * 160));
};

/** Shows a task's browser inside `container`, to watch and never to use. */
export function showTaskBrowser(
  container: HTMLElement,
  source: TaskBrowserSource,
  options: ShowTaskBrowserOptions = {},
): TaskBrowserView {
  const label = options.label ?? "The agent's browser, live";
  const root = document.createElement("div");
  root.style.cssText =
    "position:relative;width:100%;height:100%;overflow:hidden";
  root.setAttribute("role", "img");
  root.setAttribute("aria-label", label);
  const surface = document.createElement("div");
  surface.style.cssText = "position:absolute;inset:0";
  surface.inert = true;
  root.append(surface);
  container.append(root);

  let draw: (message: LiveViewOutput) => void = () => undefined;
  const picture = mountLiveView(surface, {
    readOnly: true,
    label,
    onPage: options.onPage,
    connection: {
      send: () => undefined,
      onMessage: (listener) => {
        draw = listener;
      },
    },
  });
  let page: { frame: HTMLIFrameElement; tab: string } | undefined;
  const showHosted = (url: string, tab: string) => {
    // A reconnect brings the same tab a new address, and following it reloads the page.
    if (page?.tab === tab) return;
    page?.frame.remove();
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-same-origin allow-scripts");
    frame.referrerPolicy = "no-referrer";
    frame.title = label;
    frame.tabIndex = -1;
    frame.style.cssText =
      "position:absolute;inset:0;width:100%;height:100%;border:0;pointer-events:none";
    frame.src = `${url}${url.includes("?") ? "&" : "?"}navbar=false`;
    surface.append(frame);
    page = { frame, tab };
  };

  let closed = false;
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let width = pictureWidth(root);

  const stop = () => {
    closed = true;
    clearTimeout(timer);
    sizes.disconnect();
    socket?.close();
  };
  const end = (reason: string) => {
    if (closed) return;
    stop();
    page?.frame.remove();
    options.onEnded?.(reason);
  };
  const later = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void open(), ms);
  };
  const open = async () => {
    let status: TaskStatus;
    try {
      // A WebSocket cannot renew an expired session; this request does.
      ({ status } = await source.task());
    } catch (err) {
      const refused = (err as { status?: number }).status;
      if (refused && refused >= 400 && refused < 500)
        return end("This task cannot be opened");
      if (!closed) later(RETRY_MS);
      return;
    }
    if (closed) return;
    if (OVER.has(status)) return end("The browser has closed");
    const opened = new WebSocket(source.streamUrl(width));
    socket = opened;
    opened.addEventListener("message", (event) => {
      if (closed || socket !== opened) return;
      const message = JSON.parse(event.data as string) as TaskBrowserMessage;
      if (message.type === "hosted") showHosted(message.url, message.tab);
      else draw(message);
    });
    opened.addEventListener("close", ({ code, reason }) => {
      if (closed || socket !== opened) return;
      // No browser yet is a sandbox still starting, or an agent that has not opened one.
      if (RETRIED.has(code)) later(RETRY_MS);
      else end(reason || "The browser has closed");
    });
  };

  const sizes = new ResizeObserver(() => {
    const next = pictureWidth(root);
    // Its provider's page fits itself to the frame.
    if (closed || page || next === width || root.clientWidth === 0) return;
    width = next;
    const before = socket;
    socket = undefined;
    before?.close();
    later(RESIZED_MS);
  });
  sizes.observe(root);
  void open();

  return {
    close: () => {
      stop();
      picture.unmount();
      root.remove();
    },
  };
}
