"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { FlowLog } from "@/components/flow-log";
import {
  type Append,
  type LogLine,
  runTaskWithToken,
  type RunSession,
  workloadSession,
} from "@/lib/intro";

/**
 * Workload Authorization Grant — this app plays a workload platform. Its
 * server signs a WAG for one of its agents (`sub`), the Control Plane
 * verifies it against this app's /api/workload/.well-known/jwks.json, and
 * mints a project-scoped Data Plane token for the typed application's agent
 * member. The agent's `sub` lands in the CP audit trail.
 */
export default function WorkloadPage() {
  const [prompt, setPrompt] = useState(
    "Use the partner MCP to remember that my favorite color is amber, " +
      "then read it back to me.",
  );
  const [agent, setAgent] = useState("agent/demo");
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
        "Signing a Workload Authorization Grant and exchanging it at the Control Plane (server-side) …",
      );
      const { token, runtimeId, runtime, dpUrl, scope } = await workloadSession(
        {
          agent: agent.trim() || "agent/demo",
        },
      );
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
  }, [agent, append, prompt]);

  return (
    <main>
      <h1>Workload grant — your platform vouches for its agent</h1>
      <p className="subtitle">
        The server signs an <code>oauth-wag+jwt</code> for the agent below and
        presents it to <code>/v1/oauth/token</code> as a <code>jwt-bearer</code>{" "}
        grant; no client secret is involved. <Link href="/">← all modes</Link>
      </p>

      <div className="card">
        <div className="step">Run as the agent</div>
        <label htmlFor="agent">Agent (WAG sub)</label>
        <input
          id="agent"
          value={agent}
          onChange={(e) => setAgent(e.target.value)}
          placeholder="agent/demo"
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
