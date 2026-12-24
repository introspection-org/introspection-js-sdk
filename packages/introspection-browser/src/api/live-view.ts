import type { LiveViewInput, LiveViewOutput } from "@introspection-sdk/types";

export interface LiveViewConnection {
  send(message: LiveViewInput): void;
  /** Called with a listener once, before anything is sent. */
  onMessage(listener: (message: LiveViewOutput) => void): void;
}

export interface MountLiveViewOptions {
  connection: LiveViewConnection;
  /** The address now showing. Display it: a person should see where they type. */
  onPage?: (url: string) => void;
  onClosed?: () => void;
  /** Names the view for a screen reader. */
  label?: string;
  /** Only shows the browser: sends nothing, and keeps the page's own shape. */
  readOnly?: boolean;
}

export interface MountedLiveView {
  focus(): void;
  unmount(): void;
}

/** Carries a live view over a WebSocket, as JSON. */
export function liveViewSocket(socket: WebSocket): LiveViewConnection {
  return {
    send: (message) => {
      if (socket.readyState === WebSocket.OPEN)
        socket.send(JSON.stringify(message));
    },
    onMessage: (listener) => {
      socket.addEventListener("message", (event) =>
        listener(JSON.parse(event.data as string) as LiveViewOutput),
      );
      socket.addEventListener("close", () => listener({ type: "closed" }));
    },
  };
}

const POINTER_BUTTONS = ["left", "middle", "right"] as const;

/**
 * Shows a hosted browser inside `container` and sends it the person's mouse,
 * keys and pasted text. Give the container a size; the page is fitted to it.
 */
export function mountLiveView(
  container: HTMLElement,
  options: MountLiveViewOptions,
): MountedLiveView {
  const { connection } = options;
  const abort = new AbortController();
  const canvas = document.createElement("canvas");
  canvas.style.cssText = "display:block;width:100%;height:100%;cursor:default";
  // A real text field takes the typing, so pasting, phone keyboards and
  // languages that compose characters work.
  const field = document.createElement("textarea");
  field.setAttribute("aria-label", options.label ?? "Hosted browser");
  field.autocapitalize = "off";
  field.autocomplete = "off";
  field.spellcheck = false;
  // 16px keeps a phone from zooming in when it takes focus.
  field.style.cssText =
    "position:absolute;left:0;top:0;width:1px;height:1px;opacity:0;padding:0;border:0;resize:none;font-size:16px";
  const root = document.createElement("div");
  root.style.cssText =
    "position:relative;width:100%;height:100%;overflow:hidden;touch-action:none";
  root.append(canvas, field);
  container.append(root);

  let latest = 0;
  let drawn = 0;
  const draw = async (data: string) => {
    const frame = ++latest;
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    const image = await createImageBitmap(
      new Blob([bytes], { type: "image/jpeg" }),
    );
    // Images decode out of order.
    if (frame > drawn && !abort.signal.aborted) {
      drawn = frame;
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext("2d")!.drawImage(image, 0, 0);
    }
    image.close();
  };
  connection.onMessage((message) => {
    if (abort.signal.aborted) return;
    if (message.type === "frame") void draw(message.data);
    else if (message.type === "page") options.onPage?.(message.url);
    else if (message.type === "closed") options.onClosed?.();
  });

  if (options.readOnly) {
    canvas.style.objectFit = "contain";
    field.remove();
    return {
      focus: () => undefined,
      unmount: () => {
        abort.abort();
        root.remove();
      },
    };
  }

  const on = <K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void,
  ) =>
    target.addEventListener(type, listener, {
      signal: abort.signal,
      passive: false,
    });
  const at = (event: MouseEvent) => {
    const box = canvas.getBoundingClientRect();
    return {
      x: (event.clientX - box.left) / box.width,
      y: (event.clientY - box.top) / box.height,
    };
  };
  const modifiers = (event: KeyboardEvent) =>
    (event.altKey ? 1 : 0) |
    (event.ctrlKey ? 2 : 0) |
    (event.metaKey ? 4 : 0) |
    (event.shiftKey ? 8 : 0);

  let last = { at: 0, x: 0, y: 0, clicks: 0 };
  let held: (typeof POINTER_BUTTONS)[number] | "none" = "none";
  let moved: LiveViewInput | null = null;
  on(canvas, "pointerdown", (event) => {
    event.preventDefault();
    field.focus({ preventScroll: true });
    canvas.setPointerCapture(event.pointerId);
    const again =
      event.timeStamp - last.at < 500 &&
      Math.hypot(event.clientX - last.x, event.clientY - last.y) < 5;
    last = {
      at: event.timeStamp,
      x: event.clientX,
      y: event.clientY,
      clicks: again ? Math.min(last.clicks + 1, 3) : 1,
    };
    held = POINTER_BUTTONS[event.button] ?? "left";
    connection.send({
      type: "pointer",
      action: "down",
      ...at(event),
      button: held,
      clicks: last.clicks,
    });
  });
  on(canvas, "pointerup", (event) => {
    connection.send({
      type: "pointer",
      action: "up",
      ...at(event),
      button: held,
      clicks: last.clicks,
    });
    held = "none";
  });
  on(canvas, "pointermove", (event) => {
    const waiting = moved !== null;
    moved = {
      type: "pointer",
      action: "move",
      ...at(event),
      button: held,
      clicks: 0,
    };
    // One a frame: a mouse reports far more often than a page can show.
    if (!waiting)
      requestAnimationFrame(() => {
        if (moved) connection.send(moved);
        moved = null;
      });
  });
  on(canvas, "contextmenu", (event) => event.preventDefault());
  on(canvas, "wheel", (event) => {
    event.preventDefault();
    const scale = event.deltaMode === 1 ? 16 : 1;
    connection.send({
      type: "wheel",
      ...at(event),
      dx: event.deltaX * scale,
      dy: event.deltaY * scale,
    });
  });

  const key = (event: KeyboardEvent, action: "down" | "up") => {
    if (event.isComposing) return;
    const chord = event.ctrlKey || event.metaKey;
    // Typed characters and pasting reach the field and leave it as text.
    if (chord ? event.key.toLowerCase() === "v" : [...event.key].length === 1)
      return;
    if (event.key === "Unidentified" || event.key === "Process") return;
    event.preventDefault();
    connection.send({
      type: "key",
      action,
      key: event.key,
      code: event.code,
      key_code: event.keyCode,
      modifiers: modifiers(event),
    });
  };
  on(field, "keydown", (event) => key(event, "down"));
  on(field, "keyup", (event) => key(event, "up"));
  const flush = () => {
    if (field.value) connection.send({ type: "text", text: field.value });
    field.value = "";
  };
  on(field, "input", (event) => {
    if (!(event as InputEvent).isComposing) flush();
  });
  field.addEventListener("compositionend", flush, { signal: abort.signal });

  const sizes = new ResizeObserver(([entry]) => {
    const { width, height } = entry!.contentRect;
    if (width > 0 && height > 0)
      connection.send({ type: "resize", width, height });
  });
  sizes.observe(root);

  return {
    focus: () => field.focus({ preventScroll: true }),
    unmount: () => {
      abort.abort();
      sizes.disconnect();
      root.remove();
    },
  };
}
