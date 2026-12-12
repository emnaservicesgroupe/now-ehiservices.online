import path from "node:path";
import type { NextConfig } from "next";

const API_URL = process.env.API_URL ?? "http://127.0.0.1:4000";
const isProd = process.env.NODE_ENV === "production";

const config: NextConfig = {
  transpilePackages: ["@globe-bridge/ui", "@globe-bridge/normalize"],
  outputFileTracingRoot: path.resolve(process.cwd(), "../.."), // monorepo root: makes the standalone layout deterministic
  poweredByHeader: false,
  ...(process.env.BUILD_STANDALONE ? { output: "standalone" as const } : {}), // Docker image build only
  // Same-origin API proxy: the browser only ever talks to this origin, so the refresh cookie stays SameSite=Strict
  // and no CORS is needed. In production the load balancer routes /api/* to the API directly (docs/09).
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${API_URL}/api/:path*` }];
  },
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ...(isProd ? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" }] : []),
        // 'unsafe-inline' for scripts is required by Next's bootstrap until per-request nonces land (tracked in docs/05).
        { key: "Content-Security-Policy", value: `default-src 'self'; script-src 'self' 'unsafe-inline'${isProd ? "" : " 'unsafe-eval'"}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'` },
      ],
    }];
  },
};
export default config;
