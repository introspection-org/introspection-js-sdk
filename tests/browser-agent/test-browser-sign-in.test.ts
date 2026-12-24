import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BrowserSession,
  CdpConnection,
  captureState,
  launchBrowser,
  loadState,
  summarizeState,
  type LaunchedBrowser,
  type StorageState,
} from "@introspection-sdk/browser-agent";
import { findChrome } from "./chrome";

const chrome = findChrome();

/** A site whose home page says who the cookies and local storage sign in. */
function serveSite(): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    const host = (req.headers.host ?? "").split(":")[0];
    res.setHeader("content-type", "text/html");
    if (req.url === "/login") {
      res.setHeader("set-cookie", [
        `host_session=on-${host}; Path=/; HttpOnly`,
        "wide_session=wide; Path=/; Domain=example.test; Max-Age=86400",
      ]);
      res.end(
        "<title>in</title><p>in</p><script>localStorage.setItem('token','t-1')</script>",
      );
      return;
    }
    res.end(
      `<title>home</title><p>cookies: ${req.headers.cookie ?? "none"}</p><p id="t"></p>
       <script>document.getElementById('t').textContent='token: '+localStorage.getItem('token')</script>`,
    );
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        server,
        port: typeof address === "object" && address ? address.port : 0,
      });
    }),
  );
}

describe("sign-in without a browser", () => {
  const cookie = {
    name: "a",
    value: "secret",
    domain: "app.example.test",
    path: "/",
    httpOnly: true,
    secure: true,
  };
  it("summarizes a session without its values", () => {
    const state: StorageState = {
      cookies: [cookie, { ...cookie, domain: ".example.test", expires: 1e9 }],
      origins: [
        {
          origin: "https://app.example.test",
          localStorage: [{ name: "token", value: "secret" }],
        },
      ],
    };
    expect(summarizeState(state)).toEqual({
      sites: ["app.example.test", "example.test"],
      cookies: 2,
      expires_at: "2001-09-09T01:46:40.000Z",
    });
  });
  it("refuses a session for a site that was not approved, before connecting", async () => {
    await expect(
      loadState(
        "ws://127.0.0.1:1",
        { cookies: [cookie], origins: [] },
        { domains: ["other.test"] },
      ),
    ).rejects.toThrow("not approved: app.example.test");
  });
  it.each(["https://unrelated.test", "null", ""])(
    "refuses an approved site's cookie from inside %j",
    async (topLevelSite) => {
      const partitionKey = { topLevelSite, hasCrossSiteAncestor: true };
      await expect(
        loadState(
          "ws://127.0.0.1:1",
          { cookies: [{ ...cookie, partitionKey }], origins: [] },
          { domains: ["app.example.test"] },
        ),
      ).rejects.toThrow("not approved: app.example.test in");
    },
  );
  it("needs a site to capture", async () => {
    await expect(
      captureState("ws://127.0.0.1:1", { domains: [] }),
    ).rejects.toThrow("must name a site");
  });
  it("refuses a profile name that leaves the profiles directory", async () => {
    await expect(launchBrowser({ profile: "../x" })).rejects.toThrow("profile");
  });
});

describe.skipIf(!chrome)("sign-in", { timeout: 60_000 }, () => {
  let site: Awaited<ReturnType<typeof serveSite>>;
  let profilesDir: string;
  const open: LaunchedBrowser[] = [];
  const launch = async (profile: string) => {
    const browser = await launchBrowser({
      profile,
      profilesDir,
      executablePath: chrome!,
      args: [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--host-resolver-rules=MAP *.test 127.0.0.1",
      ],
    });
    open.push(browser);
    return browser;
  };
  const url = (host: string, path = "/") =>
    `http://${host}:${site.port}${path}`;
  const read = async (browser: LaunchedBrowser, host: string) => {
    const session = await BrowserSession.connect(browser.endpoint);
    await session.navigate({ url: url(host) });
    const { text } = await session.observe();
    session.close();
    return text;
  };

  beforeAll(async () => {
    profilesDir = mkdtempSync(join(tmpdir(), "browser-sign-in-"));
    site = await serveSite();
  });
  afterAll(async () => {
    await Promise.all(open.map((browser) => browser.close()));
    await new Promise((resolve) => site.server.close(resolve));
    rmSync(profilesDir, { recursive: true, force: true, maxRetries: 10 });
  });

  it("carries only the approved site's session to another browser", async () => {
    const mine = await launch("mine");
    const session = await BrowserSession.connect(mine.endpoint);
    await session.navigate({ url: url("bank.test", "/login") });
    await session.navigate({ url: url("app.example.test", "/login") });

    const domains = ["app.example.test"];
    const state = await captureState(mine.endpoint, { domains });
    expect(state.cookies.map((c) => [c.name, c.domain]).sort()).toEqual([
      ["host_session", "app.example.test"],
      ["wide_session", ".example.test"],
    ]);
    expect(
      state.cookies.find((c) => c.name === "host_session"),
    ).not.toHaveProperty("expires");
    expect(state.origins).toEqual([
      {
        origin: new URL(url("app.example.test")).origin,
        localStorage: [{ name: "token", value: "t-1" }],
      },
    ]);

    const theirs = await launch("theirs");
    expect(await read(theirs, "app.example.test")).toContain("cookies: none");
    await loadState(theirs.endpoint, state, { domains });
    const signedIn = await read(theirs, "app.example.test");
    expect(signedIn).toContain("host_session=on-app.example.test");
    expect(signedIn).toContain("wide_session=wide");
    expect(signedIn).toContain("token: t-1");
    // The host-only cookie stays on its host, and the other site never came.
    expect(await read(theirs, "eu.app.example.test")).not.toContain(
      "host_session",
    );
    expect(await read(theirs, "bank.test")).toContain("cookies: none");
  });

  it("leaves behind an approved site's cookies set inside another website", async () => {
    const mine = await launch("partitioned");
    const cdp = await CdpConnection.connect(mine.endpoint);
    const inside = (name: string, site: string) => ({
      name,
      value: "v",
      url: "https://app.example.test/",
      secure: true,
      sameSite: "None",
      partitionKey: { topLevelSite: site, hasCrossSiteAncestor: false },
    });
    await cdp.send("Storage.setCookies", {
      cookies: [
        inside("own", "https://example.test"),
        inside("embedded", "https://unrelated.test"),
      ],
    });
    cdp.close();
    const domains = ["app.example.test"];
    const state = await captureState(mine.endpoint, { domains });
    expect(state.cookies.map((c) => c.name)).toEqual(["own"]);
    await loadState(mine.endpoint, state, { domains });
  });

  it("leaves no extra tab behind and keeps the profile between runs", async () => {
    const first = await launch("kept");
    const session = await BrowserSession.connect(first.endpoint);
    await session.navigate({ url: url("app.example.test", "/login") });
    await captureState(first.endpoint, { domains: ["*.example.test"] });
    await expect.poll(() => session.tabList()).toHaveLength(1);
    session.close();
    await first.close();

    const again = await launch("kept");
    expect(await read(again, "app.example.test")).toContain(
      "wide_session=wide",
    );
  });
});
