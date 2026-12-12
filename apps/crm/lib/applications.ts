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
  contract_signed: "done",
  visa_applied: "warning",
  visa_received: "success",
  visa_refused: "danger",
  travelled: "done",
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

import { REASON_REQUIRED as WF_REASON, ACCEPTED_OR_LATER as WF_ACCEPTED } from "@globe-bridge/workflows";
export const REASON_REQUIRED: ReadonlySet<string> = WF_REASON;
export const ACCEPTED_OR_LATER: ReadonlySet<string> = WF_ACCEPTED;

/** A fresh idempotency key per user intent; reused automatically if the same intent is retried (see useIntentKey). */
export const newKey = () => crypto.randomUUID();

export type JobStatus = "draft" | "published" | "paused" | "filled" | "expired";
export type ApprovalState = "draft" | "in_review" | "approved";
export const APPROVAL_STATES: readonly ApprovalState[] = ["draft", "in_review", "approved"];
export const JOB_STATUSES: readonly JobStatus[] = ["draft", "published", "paused", "filled", "expired"];
export type Job = {
  id: string; employerId: string; employerName: string | null; title: string; titleAr: string | null; country: string; city: string | null;
  positions: number; salaryMin: number | null; salaryMax: number | null; currency: string | null; grossNet: "gross" | "net" | null;
  hoursPerWeek: number | null; accommodation: boolean | null; meals: boolean | null; eligibility: "inside" | "outside" | "both";
  deadline: string | null; description: string | null; publicationStatus: JobStatus; publishedAt: string | null; salaryPublic: boolean;
  category: string | null; genderRequirement: "any" | "female" | "male"; genderStatement: string | null;
  approvalState: ApprovalState; approvedAt: string | null; reviewNote: string | null;
  applicationCount?: number; version: number;
};
