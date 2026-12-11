"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { FlowLog } from "@/components/flow-log";
import {
  type Append,
  idJagSession,
  type LogLine,
  runTaskWithToken,
  type RunSession,
} from "@/lib/intro";

/**
 * ID-JAG — this app plays an enterprise IdP. Its server signs an Identity
 * Assertion JWT Authorization Grant for a person (`sub`), the Control Plane
 * verifies it against this app's /api/enterprise/.well-known/jwks.json, and
 * mints a project-scoped Data Plane token for that person as a `customer`
 * member, with the application's agent as the actor.
 */
export default function IdJagPage() {
  const [prompt, setPrompt] = useState(
    "Run `introspection whoami` and tell me exactly which member you are " +
      "acting as: its id and member type. Do nothing else.",
  );
  const [user, setUser] = useState("alice");
  const [running, setRunning] = useState(false);
  const [log, setLog] = useState<LogLine[]>([]);
  const socketRef = useRef<RunSession | null>(null);

  const append = useCallback<Append>((kind, text) => {
    setLog((prev) => [...prev, { kind, text }]);
  }, []);

  useEffect(() => {
    return () => socketRef.current?.close();
  }, []);

  const run = useCallback(async () => {
    setRunning(true);
    setLog([]);
    socketRef.current?.close();
    try {
      append(
        "info",
        "Signing an ID-JAG for the person and exchanging it at the Control Plane (server-side) …",
      );
      const { token, runtimeId, runtime, dpUrl, scope } = await idJagSession({
        user: user.trim() || "alice",
      });
      append(
        "ok",
        `   ✓ token minted (scope: ${scope ?? "—"}) + runtime ${runtime ?? ""} (${runtimeId.slice(0, 8)}…) resolved`,
      );
      socketRef.current = await runTaskWithToken(dpUrl, {
        token,
        runtimeId,
        prompt,
        append,
      });
    } catch (err) {
      append("err", `✗ ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRunning(false);
    }
  }, [append, prompt, user]);

  return (
    <main>
      <h1>ID-JAG — your IdP grants an agent access for a person</h1>
      <p className="subtitle">
        The server signs an <code>oauth-id-jag+jwt</code> for the person below
        and presents it to <code>/v1/oauth/token</code> as a{" "}
        <code>jwt-bearer</code> grant; the agent then acts for that person. No
        client secret and no browser redirect. <Link href="/">← all modes</Link>
      </p>

      <div className="card">
        <div className="step">Run for the person</div>
        <label htmlFor="user">Person (ID-JAG sub)</label>
        <input
          id="user"
          value={user}
          onChange={(e) => setUser(e.target.value)}
          placeholder="alice"
        />
        <label htmlFor="prompt">Prompt</label>
        <textarea
          id="prompt"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
        />
        <button onClick={run} disabled={running}>
          {running ? "Running…" : "Run this mode"}
        </button>
      </div>

      <FlowLog log={log} />
    </main>
  );
}
