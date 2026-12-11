import { existsSync, readFileSync } from "node:fs";

import type { NextConfig } from "next";

// The host `pnpm tunnel` serves, so the dev server serves its scripts to a
// browser on it.
const tunnelHost = existsSync(".tunnel-host")
  ? readFileSync(".tunnel-host", "utf8").trim()
  : "";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  ...(tunnelHost && { allowedDevOrigins: [tunnelHost] }),
  ...(process.env.NODE_ENV === "production" && {
    output: "standalone" as const,
  }),
};

export default nextConfig;
