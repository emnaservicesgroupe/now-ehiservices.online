import type { Tone } from "@globe-bridge/ui";

export type JobStatus = "draft" | "published" | "paused" | "filled" | "expired";
export type Job = {
  id: string; legalEntityId: string; employerId: string; title: string; titleAr: string | null; country: string; city: string | null;
  positions: number; salaryMin: number | null; salaryMax: number | null; currency: string | null; grossNet: "gross" | "net" | null;
  hoursPerWeek: number | null; accommodation: boolean | null; meals: boolean | null; salaryPublic: boolean; eligibility: "inside" | "outside" | "both";
  deadline: string | null; description: string | null; publicationStatus: JobStatus; publishedAt: string | null;
  archivedAt: string | null; createdAt: string; updatedAt: string; version: number; employerName?: string | null; submittedCount?: number;
};
export type JobPage = { items: Job[]; total: number; nextCursor: string | null };

export type AppStatus = "draft" | "submitted" | "withdrawn" | "cancelled";
export type EmployerResponse = "none" | "awaiting" | "accepted" | "rejected";
export type Application = {
  id: string; candidateId: string; jobId: string; employerId: string; status: AppStatus; employerResponse: EmployerResponse;
  submittedAt: string | null; submittedBy: string | null; decisionReason: string | null; isPrimary: boolean; notes: string | null;
  createdAt: string; updatedAt: string; version: number;
  candidate: { fileNo: string; givenNames: string; familyName: string } | null; jobTitle: string | null; employerName: string | null;
};
export type AppPage = { items: Application[]; total: number; nextCursor: string | null };

export const CURRENCIES = ["EUR", "ALL", "GBP", "CHF", "USD", "CAD", "PLN", "CZK", "HUF", "RON", "SEK", "NOK", "DKK", "AED", "QAR", "SAR"] as const;

export const jobTone = (s: JobStatus): Tone =>
  s === "published" ? "success" : s === "paused" ? "warning" : s === "filled" ? "done" : s === "expired" ? "neutral" : "info";
export const appTone = (a: Pick<Application, "status" | "employerResponse">): Tone => {
  if (a.status === "submitted") return a.employerResponse === "accepted" ? "done" : a.employerResponse === "rejected" ? "danger" : "success";
  return a.status === "draft" ? "info" : "neutral";
};

export function salaryText(j: Pick<Job, "salaryMin" | "salaryMax" | "currency">, locale: string): string | null {
  if (j.salaryMin == null && j.salaryMax == null) return null;
  const f = (n: number) => {
    try { return new Intl.NumberFormat(locale, { style: "currency", currency: j.currency ?? "EUR", maximumFractionDigits: 0 }).format(n); }
    catch { return `${n} ${j.currency ?? ""}`.trim(); }
  };
  if (j.salaryMin != null && j.salaryMax != null) return j.salaryMin === j.salaryMax ? f(j.salaryMin) : `${f(j.salaryMin)} – ${f(j.salaryMax)}`;
  return f((j.salaryMin ?? j.salaryMax)!);
}
