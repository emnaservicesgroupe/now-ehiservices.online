import type { ApplicationStatus } from "@globe-bridge/workflows";

export type { ApplicationStatus };
export type Tone = "neutral" | "info" | "success" | "done" | "warning" | "attention" | "danger" | "credit";

/** One colour language for the whole CRM (docs/06): green = confirmed/positive, yellow = waiting, blue = in progress,
 *  orange = needs attention, red = rejected/withdrawn/cancelled. The text label always accompanies the colour. */
export const STATUS_TONE: Record<ApplicationStatus, Tone> = {
  applied: "success",
  waiting_review: "warning",
  interview_scheduled: "info",
  interview_completed: "info",
  documents_required: "attention",
  accepted: "success",
  rejected: "danger",
  on_hold: "attention",
  withdrawn: "danger",
  cancelled: "danger",
};

export type EmployerApplication = {
  id: string; candidateId: string; employerId: string; employerName: string | null; position: string;
  status: ApplicationStatus; isPrimary: boolean; submittedBy: string; submittedByName: string | null;
  submittedAt: string; statusChangedAt: string; version: number; nextStatuses: ApplicationStatus[];
};
export type HistoryEntry = {
  id: number; from: ApplicationStatus | null; to: ApplicationStatus; kind: "created" | "transition" | "correction";
  reason: string | null; note: string | null; at: string; changedByName: string | null; changedByOwner: boolean;
};
export type Employer = { id: string; legalEntityId: string; name: string; country: string | null; status: "active" | "inactive"; version: number; createdAt: string };
export type EmployerSummary = { applications: number; candidatesWithApplications: number; byStatus: Record<ApplicationStatus, number> };
export type HeadlineApplication = { status: ApplicationStatus; employerName: string | null; isPrimary: boolean; count: number };

export const REASON_REQUIRED: ReadonlySet<string> = new Set(["rejected", "withdrawn", "cancelled"]);

/** A fresh idempotency key per user intent; reused automatically if the same intent is retried (see useIntentKey). */
export const newKey = () => crypto.randomUUID();
