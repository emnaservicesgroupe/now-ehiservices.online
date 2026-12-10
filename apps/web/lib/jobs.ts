// Server-side only: called from server components (no client bundle ever sees API_URL).
import type { Interest, Locale } from "./content";

/** Public job, exactly as the API's anonymous endpoint returns it (no employer, no staff data). */
export type PublicJob = {
  id: string; title: string; titleAr: string | null; country: string; city: string | null; positions: number;
  salaryMin: number | null; salaryMax: number | null; currency: string | null; grossNet: "gross" | "net" | null;
  hoursPerWeek: number | null; accommodation: boolean | null; meals: boolean | null; eligibility: "inside" | "outside" | "both";
  deadline: string | null; description: string | null; publishedAt: string;
};
export type JobPage = { items: PublicJob[]; total: number; page: number; pageSize: number };

const API = process.env.API_URL ?? "http://127.0.0.1:4000";

async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${API}${path}`, { cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`API ${r.status}`);
    return (await r.json()) as T;
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("API")) throw e;
    throw new Error("API unreachable");
  }
}

export const listJobs = (q: { q?: string; country?: string; page?: number }) => {
  const p = new URLSearchParams();
  if (q.q) p.set("q", q.q);
  if (q.country) p.set("country", q.country);
  if (q.page && q.page > 1) p.set("page", String(q.page));
  return get<JobPage>(`/api/v1/public/jobs?${p}`);
};
export const jobCountries = () => get<{ items: Array<{ country: string; count: number }> }>("/api/v1/public/jobs/countries");
export const getJob = (id: string) => (/^[0-9a-f-]{36}$/i.test(id) ? get<PublicJob>(`/api/v1/public/jobs/${id}`) : Promise.resolve(null));

export const jobTitle = (j: PublicJob, l: Locale) => (l === "ar" && j.titleAr ? j.titleAr : j.title);
export const countryName = (code: string, l: Locale) => {
  try { return new Intl.DisplayNames([l], { type: "region" }).of(code) ?? code; } catch { return code; }
};
export const place = (j: PublicJob, l: Locale) => [j.city, countryName(j.country, l)].filter(Boolean).join(l === "ar" ? "، " : ", ");
export const day = (iso: string, l: Locale) =>
  new Intl.DateTimeFormat(l === "ar" ? "ar-u-nu-latn" : "en-GB", { dateStyle: "long", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`));
export const money = (n: number, currency: string, l: Locale) =>
  new Intl.NumberFormat(l === "ar" ? "ar-u-nu-latn" : "en-GB", { style: "currency", currency, maximumFractionDigits: 0 }).format(n);

/** The contact form's "interest" that fits a job, so the inquiry lands with the right team. */
export function interestFor(j: PublicJob): Interest {
  if (j.country === "AL") return j.eligibility === "inside" ? "albania_inside" : "albania_abroad";
  if (j.country === "RO") return "romania";
  if (j.country === "CA") return "canada_job_search";
  return "other";
}
