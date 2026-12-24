/**
 * What crosses between a person's page and the browser it shows them. The page
 * never gets CDP, which could read every cookie: only these messages.
 */

/** Coordinates run from 0 to 1 across the frame, whatever size it is drawn at. */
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

export type LiveViewOutput =
  /** A base64 JPEG of the page. */
  | { type: "frame"; data: string }
  /** The address to show, with no query. Someone only watching gets the site alone. */
  | { type: "page"; url: string }
  | { type: "closed" };
