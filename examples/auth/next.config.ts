import type { NextConfig } from "next";

// `pnpm tunnel`'s host, so the dev server serves its scripts to a browser on it.
const tunnelHost = process.env.TUNNEL_DOMAIN
  ? `dev-${(process.env.TUNNEL_DEV || process.env.USER || "")
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-")}-auth.${process.env.TUNNEL_DOMAIN}`
  : undefined;

const nextConfig: NextConfig = {
  reactStrictMode: true,
  ...(tunnelHost && { allowedDevOrigins: [tunnelHost] }),
  ...(process.env.NODE_ENV === "production" && {
    output: "standalone" as const,
  }),
};

export default nextConfig;
