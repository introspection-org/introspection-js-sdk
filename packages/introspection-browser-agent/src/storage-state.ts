import { CdpConnection, type CdpConnectOptions } from "./cdp.js";
import { hostAllowed } from "./session.js";

/** One cookie, as CDP's `Network.Cookie` spells it. */
export interface StoredCookie {
  name: string;
  value: string;
  /** A leading dot means subdomains receive it too. */
  domain: string;
  path: string;
  /** Seconds since the epoch; absent for a cookie that ends with the browser. */
  expires?: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean };
}

/** A signed-in session on some sites. As sensitive as a password: never log it. */
export interface StorageState {
  cookies: StoredCookie[];
  origins: {
    origin: string;
    localStorage: { name: string; value: string }[];
  }[];
}

export interface StorageStateOptions extends CdpConnectOptions {
  /** The sites the person agreed to. `*.example.com` matches subdomains only. */
  domains: string[];
}

/** What to show a person before their session is saved. It holds no values. */
export interface StorageStateSummary {
  sites: string[];
  cookies: number;
  /** When the last dated cookie expires, or null when none is dated. */
  expires_at: string | null;
}

type CdpCookie = StoredCookie & { session: boolean };

function requireDomains(domains: string[]): void {
  if (domains.length === 0) throw new Error("domains must name a site");
  for (const domain of domains) {
    if (!/^(\*\.)?([a-z0-9-]+\.)*[a-z0-9-]+$/i.test(domain.trim())) {
      throw new Error(`${JSON.stringify(domain)} is not a host`);
    }
  }
}

/**
 * Whether an approved site would be sent this cookie. One set while its site was
 * embedded in another website belongs to the visit there, so that must be approved too.
 */
function cookieAllowed(
  { domain, partitionKey }: Pick<StoredCookie, "domain" | "partitionKey">,
  domains: string[],
): boolean {
  if (!domainAllowed(domain, domains)) return false;
  if (!partitionKey) return true;
  const { topLevelSite } = partitionKey;
  if (!URL.canParse(topLevelSite)) return false;
  const { hostname } = new URL(topLevelSite);
  return hostname !== "" && domainAllowed(`.${hostname}`, domains);
}

/**
 * A sign-in on `app.example.com` is often kept in a `.example.com` cookie, so
 * that counts.
 */
function domainAllowed(domain: string, domains: string[]): boolean {
  const host = domain.replace(/^\./, "").toLowerCase();
  if (hostAllowed(`https://${host}`, domains)) return true;
  if (!domain.startsWith(".")) return false;
  return domains.some((pattern) => {
    const site = pattern.trim().toLowerCase().replace(/^\*\./, "");
    return site === host || site.endsWith(`.${host}`);
  });
}

/**
 * Runs `script` on an empty page of `origin`. The request is answered here, so
 * the site is never contacted and none of its code runs.
 */
async function onOrigin<T>(
  cdp: CdpConnection,
  origin: string,
  script: string,
): Promise<T> {
  const { targetId } = await cdp.send<{ targetId: string }>(
    "Target.createTarget",
    { url: "about:blank", background: true },
  );
  try {
    const { sessionId } = await cdp.send<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId, flatten: true },
    );
    await cdp.send(
      "Fetch.enable",
      { patterns: [{ urlPattern: "*" }] },
      sessionId,
    );
    const off = cdp.on((event) => {
      if (
        event.sessionId !== sessionId ||
        event.method !== "Fetch.requestPaused"
      )
        return;
      cdp
        .send(
          "Fetch.fulfillRequest",
          {
            requestId: event.params.requestId,
            responseCode: 200,
            responseHeaders: [{ name: "content-type", value: "text/html" }],
            body: "",
          },
          sessionId,
        )
        // The tab closed first; the navigation below reports any real failure.
        .catch(() => undefined);
    });
    try {
      const { errorText } = await cdp.send<{ errorText?: string }>(
        "Page.navigate",
        { url: origin },
        sessionId,
      );
      if (errorText) throw new Error(`could not open ${origin}: ${errorText}`);
      const { result, exceptionDetails } = await cdp.send<{
        result: { value: T };
        exceptionDetails?: unknown;
      }>(
        "Runtime.evaluate",
        {
          expression: `(() => { if (location.origin !== ${JSON.stringify(origin)}) throw new Error("wrong page"); ${script} })()`,
          returnByValue: true,
        },
        sessionId,
      );
      if (exceptionDetails) {
        throw new Error(`could not reach the local storage of ${origin}`);
      }
      return result.value;
    } finally {
      off();
    }
  } finally {
    await cdp.send("Target.closeTarget", { targetId });
  }
}

/**
 * Reads a signed-in session for the approved sites and nothing else. Local
 * storage is read for each exact domain and for approved sites open in a tab.
 */
export async function captureState(
  endpoint: string,
  options: StorageStateOptions,
): Promise<StorageState> {
  requireDomains(options.domains);
  const cdp = await CdpConnection.connect(endpoint, options);
  try {
    const { cookies } = await cdp.send<{ cookies: CdpCookie[] }>(
      "Storage.getCookies",
    );
    const { targetInfos } = await cdp.send<{
      targetInfos: { type: string; url: string }[];
    }>("Target.getTargets");
    const origins = new Set([
      ...options.domains
        .filter((domain) => !domain.trim().startsWith("*."))
        .map((domain) => new URL(`https://${domain.trim()}`).origin),
      ...targetInfos
        .filter(
          (target) =>
            target.type === "page" &&
            /^https?:/.test(target.url) &&
            hostAllowed(target.url, options.domains),
        )
        .map((target) => new URL(target.url).origin),
    ]);
    const state: StorageState = {
      cookies: cookies
        .filter((cookie) => cookieAllowed(cookie, options.domains))
        .map((cookie) => ({
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: cookie.path,
          ...(cookie.session ? {} : { expires: cookie.expires }),
          httpOnly: cookie.httpOnly,
          secure: cookie.secure,
          ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
          ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
        })),
      origins: [],
    };
    for (const origin of origins) {
      const localStorage = await onOrigin<{ name: string; value: string }[]>(
        cdp,
        origin,
        "return Object.entries(localStorage).map(([name, value]) => ({ name, value }));",
      );
      if (localStorage.length > 0) state.origins.push({ origin, localStorage });
    }
    return state;
  } finally {
    cdp.close();
  }
}

/** Signs a browser in with a captured session, before the agent's first page. */
export async function loadState(
  endpoint: string,
  state: StorageState,
  options: StorageStateOptions,
): Promise<void> {
  requireDomains(options.domains);
  const outside = [
    ...state.cookies
      .filter((cookie) => !cookieAllowed(cookie, options.domains))
      .map(({ domain, partitionKey }) =>
        partitionKey ? `${domain} in ${partitionKey.topLevelSite}` : domain,
      ),
    ...state.origins
      .filter(({ origin }) => !hostAllowed(origin, options.domains))
      .map(({ origin }) => origin),
  ];
  if (outside.length > 0) {
    throw new Error(
      `the session covers sites that were not approved: ${[...new Set(outside)].join(", ")}`,
    );
  }
  const cdp = await CdpConnection.connect(endpoint, options);
  try {
    await cdp.send("Storage.setCookies", {
      cookies: state.cookies.map(({ domain, ...cookie }) => ({
        ...cookie,
        // A URL without a domain keeps a host-only cookie off subdomains.
        ...(domain.startsWith(".")
          ? { domain }
          : {
              url: `${cookie.secure ? "https" : "http"}://${domain}${cookie.path}`,
            }),
      })),
    });
    for (const { origin, localStorage } of state.origins) {
      await onOrigin(
        cdp,
        origin,
        `for (const { name, value } of ${JSON.stringify(localStorage)}) localStorage.setItem(name, value);`,
      );
    }
  } finally {
    cdp.close();
  }
}

export function summarizeState(state: StorageState): StorageStateSummary {
  const dated = state.cookies.flatMap((c) => (c.expires ? [c.expires] : []));
  return {
    sites: [
      ...new Set([
        ...state.cookies.map((cookie) => cookie.domain.replace(/^\./, "")),
        ...state.origins.map(({ origin }) => new URL(origin).hostname),
      ]),
    ].sort(),
    cookies: state.cookies.length,
    expires_at: dated.length
      ? new Date(Math.max(...dated) * 1000).toISOString()
      : null,
  };
}
