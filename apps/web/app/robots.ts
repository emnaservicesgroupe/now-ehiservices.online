import type { MetadataRoute } from "next";

const SITE = process.env.SITE_URL ?? "http://localhost:3001";

export default function robots(): MetadataRoute.Robots {
  // Index only when a real public URL is configured; a staging/preview must never be indexed.
  const live = Boolean(process.env.SITE_URL) && process.env.ALLOW_INDEXING === "true";
  return live ? { rules: [{ userAgent: "*", allow: "/", disallow: ["/api/"] }], sitemap: `${SITE}/sitemap.xml` } : { rules: [{ userAgent: "*", disallow: "/" }] };
}
