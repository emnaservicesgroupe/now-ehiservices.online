import type { MetadataRoute } from "next";

const SITE = process.env.SITE_URL ?? "http://localhost:3001";
const PAGES = ["", "/jobs", "/services", "/employers", "/agencies", "/about", "/contact", "/apply", "/privacy"];

export default function sitemap(): MetadataRoute.Sitemap {
  return PAGES.flatMap((p) => (["en", "ar"] as const).map((l) => ({
    url: `${SITE}/${l}${p}`,
    alternates: { languages: { en: `${SITE}/en${p}`, ar: `${SITE}/ar${p}` } },
  })));
}
