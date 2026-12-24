import type { AGUIEvent, LiveViewOutput } from "@introspection-sdk/types";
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

/** What the client gives this module: the browser task's run, pictures at most `width` wide. */
export type TaskBrowserSource = (
  width: number,
  signal: AbortSignal,
) => AsyncIterable<AGUIEvent>;

const RESIZED_MS = 300;

/** The picture's width: as sharp as this screen shows it, in steps so a drag does not reopen the stream. */
const pictureWidth = (container: HTMLElement) => {
  const pixels = container.clientWidth * (window.devicePixelRatio || 1);
  return Math.min(1_920, Math.max(160, Math.ceil(pixels / 160) * 160));
};

/** Shows a browser task's run inside `container`, to watch and never to use. */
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
  let watching = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let width = pictureWidth(root);

  const stop = () => {
    closed = true;
    clearTimeout(timer);
    sizes.disconnect();
    watching.abort();
  };
  const end = (reason: string) => {
    if (closed) return;
    stop();
    page?.frame.remove();
    options.onEnded?.(reason);
  };
  const open = async () => {
    const { signal } = (watching = new AbortController());
    let reason = "The browser has closed";
    try {
      for await (const event of source(width, signal)) {
        if (signal.aborted) return;
        if (event.type !== "CUSTOM") continue;
        const { name, value } = event;
        if (name === "browser_page") draw({ type: "page", url: value.url });
        else if (name === "browser_frame")
          draw({ type: "frame", data: value.data });
        // The address drives the browser: never keep or log it.
        else if (name === "browser_view") showHosted(value.url, value.tab);
      }
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status && status >= 400 && status < 500)
        reason = "This browser cannot be watched";
    }
    if (!signal.aborted) end(reason);
  };

  const sizes = new ResizeObserver(() => {
    const next = pictureWidth(root);
    // Its provider's page fits itself to the frame.
    if (closed || page || next === width || root.clientWidth === 0) return;
    width = next;
    watching.abort();
    clearTimeout(timer);
    timer = setTimeout(() => void open(), RESIZED_MS);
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
