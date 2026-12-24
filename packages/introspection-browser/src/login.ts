const MESSAGE = "introspection-browser";
/** Long enough for the page to end its browser before its frame goes. */
const CLOSE_AFTER_MS = 500;

export interface ShowLoginOptions {
  /** The browser is up, and the person can sign in. */
  onStarted?: () => void;
  /** Their login is saved as their connection. */
  onSaved?: () => void;
  /** It was not saved, and why. They can go on and try again. */
  onRefused?: (reason: string) => void;
  /** The browser ended with nothing saved, and why. */
  onClosed?: (reason: string) => void;
  /** Names the frame for a screen reader. */
  title?: string;
}

export interface LoginView {
  /** Takes the page away, and ends the browser if nothing was saved. */
  close(): void;
}

/**
 * Shows a person the page they sign in to a website on, filling `container`.
 *
 * `liveViewUrl` is the `live_view_url` your backend got from
 * `browsers.create()`. The page is the same for Introspection, Browserbase and
 * Kernel browsers. What the person types goes to the website: this page is
 * only told how far they are.
 */
export function showLogin(
  container: HTMLElement,
  liveViewUrl: string,
  options: ShowLoginOptions = {},
): LoginView {
  const { origin } = new URL(liveViewUrl);
  const frame = document.createElement("iframe");
  frame.src = liveViewUrl;
  frame.title = options.title ?? "Sign in";
  frame.allow = "autoplay; clipboard-read; clipboard-write";
  frame.referrerPolicy = "no-referrer";
  frame.style.cssText = "display:block;width:100%;height:100%;border:0";

  let over = false;
  const end = () => {
    over = true;
    window.removeEventListener("message", heard);
  };
  const heard = (event: MessageEvent) => {
    if (
      event.source !== frame.contentWindow ||
      event.origin !== origin ||
      event.data?.type !== MESSAGE
    )
      return;
    const { state, reason } = event.data as { state: string; reason?: string };
    if (state === "started") options.onStarted?.();
    else if (state === "refused") options.onRefused?.(reason ?? "");
    else if (state === "saved") {
      end();
      options.onSaved?.();
    } else if (state === "closed") {
      end();
      options.onClosed?.(reason ?? "");
    }
  };
  window.addEventListener("message", heard);
  container.append(frame);

  return {
    close: () => {
      if (over) {
        frame.remove();
        return;
      }
      end();
      frame.contentWindow?.postMessage(
        { type: MESSAGE, action: "close" },
        origin,
      );
      frame.style.display = "none";
      window.setTimeout(() => frame.remove(), CLOSE_AFTER_MS);
    },
  };
}
