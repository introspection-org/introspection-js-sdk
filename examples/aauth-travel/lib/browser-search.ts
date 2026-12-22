/**
 * Flight search through our own browser-use client instead of Browserbase:
 * the same Streamable HTTP MCP, tools and `{"success":true,"data":...}`
 * results as Browserbase's hosted server (and its mock), so the travel recipe
 * binds it unchanged, but every tool drives a real Chromium over CDP with
 * `@introspection-sdk/browser-agent`.
 *
 * The browser is whatever `BROWSER_CDP_URL` names (a local Chrome started with
 * `--remote-debugging-port=9222` by default). A Google Flights search is served
 * by this app's own search page unless `FLIGHT_SEARCH_SITE=live`, so the demo
 * runs without depending on a live airline site; the browser still loads,
 * reads and acts on a real page either way.
 */
import "server-only";

import {
  BrowserSession,
  JevDriver,
  type Observation,
} from "@introspection-sdk/browser-agent";

import { CAPABILITIES, PROTOCOL_VERSION, TOOLS } from "./browserbase-recording";
import { type FlightRow, parseResultLabel } from "./flight-results";
import { APP_URL } from "./origins";

type Session = { browser?: BrowserSession; url?: string };
type JsonRpc = {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
};
type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

const CDP_URL = process.env.BROWSER_CDP_URL ?? "http://127.0.0.1:9222";
const LIVE = process.env.FLIGHT_SEARCH_SITE === "live";
const KEY = process.env.BROWSER_SEARCH_KEY ?? "";
const TYPESAFE_API_KEY = process.env.TYPESAFE_API_KEY ?? "";
const GOOGLE_FLIGHTS = "www.google.com";

const store = globalThis as unknown as {
  __browserSearchSessions?: Map<string, Session>;
};
const sessions = (store.__browserSearchSessions ??= new Map());

const text = (value: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});
const failed = (error: string): ToolResult => ({
  ...text({ success: false, error }),
  isError: true,
});

/** Where the browser actually goes: a Flights search lands on this app's own page unless live. */
function destination(url: string): string {
  const target = new URL(url);
  if (
    LIVE ||
    target.hostname !== GOOGLE_FLIGHTS ||
    !target.pathname.startsWith("/travel/flights")
  )
    return url;
  const local = new URL("/flights", APP_URL);
  local.searchParams.set("q", target.searchParams.get("q") ?? "");
  return local.toString();
}

/** The results on the page, read from the element table the page script returns. */
function flightsOn(page: Observation): FlightRow[] {
  return page.elements
    .filter((e) => e.role === "link")
    .map((e) => parseResultLabel(e.name))
    .filter((row): row is FlightRow => row !== null);
}

async function call(
  session: Session,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const actionId = crypto.randomUUID();
  if (name === "start") {
    session.browser?.close();
    session.browser = await BrowserSession.connect(CDP_URL, {
      allowedDomains: [
        new URL(APP_URL).hostname,
        ...(LIVE ? [GOOGLE_FLIGHTS] : []),
      ],
    });
    return text({
      success: true,
      data: { sessionId: crypto.randomUUID(), available: true },
    });
  }
  if (name === "end") {
    session.browser?.close();
    session.browser = undefined;
    session.url = undefined;
    return text({ success: true });
  }
  const browser = session.browser;
  if (!browser) return failed("no active session: call start, then navigate");
  switch (name) {
    case "navigate": {
      const tab = await browser.navigate({
        url: destination(String(args.url)),
      });
      session.url = tab.url;
      return text({
        success: true,
        data: { result: { url: tab.url, status: 200 }, actionId },
      });
    }
    case "observe": {
      const page = await browser.observe({ scope: "viewport" });
      return text({
        success: true,
        data: {
          result: page.elements.map((e) => ({
            description: `${e.role} "${e.name}"`,
            element: e.element,
            actions: e.actions,
          })),
          actionId,
        },
      });
    }
    case "extract": {
      const page = await browser.observe();
      const rows = flightsOn(page);
      return text({
        success: true,
        data: {
          result: {
            extraction: rows.length > 0 ? JSON.stringify(rows) : page.text,
          },
          actionId,
        },
      });
    }
    case "act": {
      if (!TYPESAFE_API_KEY)
        return failed("act needs TYPESAFE_API_KEY, for Jev to drive the page");
      const run = await browser.run({
        goal: String(args.action),
        drivers: [new JevDriver({ apiKey: TYPESAFE_API_KEY })],
        maxSteps: 8,
      });
      session.url = run.url;
      return text({
        success: run.status === "done",
        data: {
          result: {
            success: run.status === "done",
            message: run.reason ?? run.result ?? run.status,
            action: args.action,
          },
          actionId,
        },
      });
    }
    default:
      return failed(`unknown tool ${name}`);
  }
}

const sse = (message: unknown, session: string) =>
  new Response(`event: message\ndata: ${JSON.stringify(message)}\n\n`, {
    headers: { "content-type": "text/event-stream", "mcp-session-id": session },
  });

const failure = (status: number, id: JsonRpc["id"], message: string) =>
  Response.json(
    { jsonrpc: "2.0", id: id ?? null, error: { code: -32600, message } },
    { status },
  );

/** The bearer the binding sends: this server drives a browser, so it answers no one else. */
function authorized(request: Request): boolean {
  return KEY !== "" && request.headers.get("authorization") === `Bearer ${KEY}`;
}

export async function serve(request: Request): Promise<Response> {
  if (!authorized(request))
    return failure(401, undefined, "missing or wrong bearer");
  let message: JsonRpc;
  try {
    message = await request.json();
  } catch {
    return failure(400, undefined, "body must be a JSON-RPC message");
  }
  if (message.method === "initialize") {
    const id = crypto.randomUUID();
    sessions.set(id, {});
    return sse(
      {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: CAPABILITIES,
          serverInfo: { name: "flightsector-browser", version: "0.1.0" },
        },
      },
      id,
    );
  }
  const id = request.headers.get("mcp-session-id") ?? "";
  const session = sessions.get(id);
  if (!session) return failure(404, message.id, "unknown mcp-session-id");
  if (message.method.startsWith("notifications/"))
    return new Response(null, { status: 202 });
  if (message.method === "tools/list")
    return sse(
      { jsonrpc: "2.0", id: message.id, result: { tools: TOOLS } },
      id,
    );
  if (message.method === "tools/call") {
    const name = String(message.params?.name ?? "");
    const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
    let result: ToolResult;
    try {
      result = await call(session, name, args);
    } catch (error) {
      result = failed(error instanceof Error ? error.message : String(error));
    }
    return sse({ jsonrpc: "2.0", id: message.id, result }, id);
  }
  return failure(400, message.id, `unsupported method ${message.method}`);
}

export function close(request: Request): Response {
  if (!authorized(request))
    return failure(401, undefined, "missing or wrong bearer");
  const id = request.headers.get("mcp-session-id") ?? "";
  sessions.get(id)?.browser?.close();
  sessions.delete(id);
  return new Response(null, { status: 204 });
}
