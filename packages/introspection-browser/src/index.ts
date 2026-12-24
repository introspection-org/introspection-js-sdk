/**
 * Introspection Browser SDK
 *
 * Provides an API for tracking events and feedback in the browser.
 *
 * @example
 * ```typescript
 * import { IntrospectionClient } from "@introspection-sdk/introspection-browser";
 *
 * const client = new IntrospectionClient({
 *   token: "intro_xxx",
 * });
 *
 * // Set identity once
 * client.identify("user_123", { email: "user@example.com" });
 *
 * // Track events
 * client.track("Button Clicked", { buttonId: "submit" });
 * client.logEvent("checkout.completed", { orderId: "o_1" });
 *
 * // Track feedback
 * client.feedback("thumbs_up", { comments: "Very helpful response" });
 * client.feedback("thumbs_down", {
 *   responseId: "msg_123",
 *   comments: "Off topic",
 * });
 * ```
 */

// Client exports
export { IntrospectionClient } from "./client.js";

// A website login, in the customer's own page
export { showLogin } from "./login.js";
export type { LoginView, ShowLoginOptions } from "./login.js";

// Type exports
export type {
  AdvancedOptions,
  IntrospectionClientOptions,
  FeedbackOptions,
  UserTraits,
  LogEventOptions,
  LogEventSeverity,
} from "./types.js";

// Version
export { VERSION } from "./version.js";
