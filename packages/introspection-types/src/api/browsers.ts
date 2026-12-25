import type { IsoDate, Uuid } from "./common.js";

/** A browser opened for one person to sign in to a website with. */
export interface Browser {
  /** Its task's id. */
  id: Uuid;
  /**
   * A page to show that person in a frame, as `showLogin` in
   * `@introspection-sdk/introspection-browser` does. Whoever holds the URL can
   * use the browser: give it to them alone, and keep it out of logs.
   */
  live_view_url: string;
  /** When the page stops opening. */
  expires_at: IsoDate;
}

export interface BrowserCreateParams {
  /** The browser login connector to sign in to. */
  connector_id: Uuid;
  /**
   * Fewer of the other sites the connector lets a sign-in open. All of them
   * when left out; a site it does not allow is refused.
   */
  allowed_domains?: string[];
}
