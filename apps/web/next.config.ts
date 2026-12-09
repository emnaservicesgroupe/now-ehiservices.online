import path from "node:path";
import type { NextConfig } from "next";

const API_URL = process.env.API_URL ?? "http://127.0.0.1:4000";
const isProd = process.env.NODE_ENV === "production";

const config: NextConfig = {
  transpilePackages: ["@globe-bridge/ui"],
  outputFileTracingRoot: path.resolve(process.cwd(), "../.."), // monorepo root: makes the standalone layout deterministic
  poweredByHeader: false,
  ...(process.env.BUILD_STANDALONE ? { output: "standalone" as const } : {}), // Docker image build only
  async redirects() {
    return [{ source: "/", destination: "/en", permanent: false }];
  },
  // Same-origin proxy for the contact form (no CORS). In production the load balancer routes /api/* straight to the API.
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
        { key: "Content-Security-Policy", value: `default-src 'self'; script-src 'self' 'unsafe-inline'${isProd ? "" : " 'unsafe-eval'"}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'` },
      ],
    }];
  },
};
export default config;
