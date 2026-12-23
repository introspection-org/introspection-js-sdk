import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface LaunchOptions {
  /** Names the profile directory, so separate sign-ins stay separate. Default `default`. */
  profile?: string;
  /** Holds the profiles. Default `~/.introspection/browser`, which the CLI shares. */
  profilesDir?: string;
  /** Opened first: the site's sign-in page. */
  url?: string;
  /** Default: Chrome or Chromium where it usually installs. */
  executablePath?: string;
  /** Extra Chrome flags. */
  args?: string[];
  timeoutMs?: number;
}

export interface LaunchedBrowser {
  /** Loopback CDP endpoint, for `BrowserSession.connect` and `captureState`. */
  endpoint: string;
  profileDir: string;
  /** Closes Chrome and keeps its profile. */
  close(): Promise<void>;
}

const INSTALLED: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ],
  linux: [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ],
  win32: ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"].flatMap((v) => {
    const root = process.env[v];
    return root ? [join(root, "Google/Chrome/Application/chrome.exe")] : [];
  }),
};

function chromePath(): string {
  const found = INSTALLED[process.platform]?.find((path) => existsSync(path));
  if (!found) {
    throw new Error("Chrome was not found; pass executablePath");
  }
  return found;
}

/**
 * Opens a visible Chrome on a profile of its own, never the person's everyday
 * one, so they can sign in to a site themselves.
 */
export async function launchBrowser(
  options: LaunchOptions = {},
): Promise<LaunchedBrowser> {
  const profile = options.profile ?? "default";
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(profile)) {
    throw new Error(
      `profile ${JSON.stringify(profile)} must be letters, digits, - or _`,
    );
  }
  const profileDir = join(
    options.profilesDir ?? join(homedir(), ".introspection", "browser"),
    profile,
  );
  const binary = options.executablePath ?? chromePath();
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  // Left by an earlier run, it would name a port nothing listens on.
  const portFile = join(profileDir, "DevToolsActivePort");
  rmSync(portFile, { force: true });

  const child = spawn(
    binary,
    [
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      ...(options.args ?? []),
      options.url ?? "about:blank",
    ],
    { stdio: "ignore" },
  );
  let failure: Error | null = null;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", (err) => {
      failure = err;
      resolve();
    });
  });
  const running = () =>
    !failure && child.exitCode === null && child.signalCode === null;
  const close = async () => {
    if (running()) child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await exited;
    clearTimeout(force);
  };

  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  for (;;) {
    const [port, path] = existsSync(portFile)
      ? readFileSync(portFile, "utf8").split("\n")
      : [];
    if (port && path) {
      return { endpoint: `ws://127.0.0.1:${port}${path}`, profileDir, close };
    }
    if (!running()) {
      throw new Error(
        `Chrome did not start; is profile ${profile} already open?`,
        { cause: failure ?? undefined },
      );
    }
    if (Date.now() > deadline) {
      await close();
      throw new Error("Chrome did not open its debugging port in time");
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
