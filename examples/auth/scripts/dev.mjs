#!/usr/bin/env node
// `pnpm dev`: the app on :3200, and, when .env.local names MCP_TLS_CERT and
// MCP_TLS_KEY, its /api/mcp over TLS on MCP_TLS_PORT (3443), because a
// sandbox's egress reaches an MCP server only over TLS. Against a local stack,
// setup.sh points them at introspection-cloud's generated/emulate/mcp-tls.*,
// which `make dev-local-mcp` has the egress trust.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { createServer } from "node:tls";

const APP_PORT = 3200;

function envLocal() {
  if (!existsSync(".env.local")) return {};
  return Object.fromEntries(
    readFileSync(".env.local", "utf8")
      .split("\n")
      .map((line) => line.match(/^([A-Z0-9_]+)=(.*)$/))
      .filter(Boolean)
      .map(([, key, value]) => [key, value.replace(/^'(.*)'$/, "$1")]),
  );
}

const env = { ...envLocal(), ...process.env };
if (env.MCP_TLS_CERT && env.MCP_TLS_KEY) {
  const port = Number(env.MCP_TLS_PORT || 3443);
  createServer(
    {
      cert: readFileSync(env.MCP_TLS_CERT),
      key: readFileSync(env.MCP_TLS_KEY),
      ALPNProtocols: ["http/1.1"],
    },
    (client) => {
      const app = connect(APP_PORT, "127.0.0.1");
      client.pipe(app).pipe(client);
      client.on("error", () => app.destroy());
      app.on("error", () => client.destroy());
    },
  ).listen(port, () => {
    console.log(`▲ MCP over TLS: https://host.docker.internal:${port}/api/mcp`);
  });
}

const next = spawn("next", ["dev", "--turbopack", "--port", String(APP_PORT)], {
  stdio: "inherit",
  shell: process.platform === "win32",
});
next.on("exit", (code) => process.exit(code ?? 0));
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => next.kill(signal));
}
