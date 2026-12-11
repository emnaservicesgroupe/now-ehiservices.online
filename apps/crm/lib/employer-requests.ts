import type { Tone } from "@globe-bridge/ui";

export type RequestState = "pending" | "needs_info" | "approved" | "rejected" | "withdrawn" | "revoked";
export type EmployerRequest = {
  id: string; employer: { id: string; name: string }; candidate: { id: string; fileNo: string; name: string };
  job: { id: string; title: string } | null; contactName: string | null; channel: string; comment: string | null;
  state: RequestState; stateReason: string | null; createdAt: string; createdByName: string; decidedAt: string | null; decidedByName: string | null;
  version: number; reservation: { endsAt: string; state: "active" | "released" | "expired" } | null;
  access: { fields: string[]; revokedAt: string | null } | null;
};
export type Availability = { state: "available" | "reserved" | "unavailable"; employerName: string | null; requestId: string | null; until: string | null };
export type RequestEvent = { id: string; from: string | null; to: string; reason: string | null; at: string; actor: string };

export const REQUEST_TONE: Record<RequestState, Tone> = {
  pending: "warning", needs_info: "attention", approved: "success", rejected: "danger", withdrawn: "neutral", revoked: "credit",
};
export const AVAILABILITY_TONE: Record<Availability["state"], Tone> = { available: "success", reserved: "info", unavailable: "neutral" };

export type InterviewState = "proposed" | "confirmed" | "reschedule_requested" | "cancelled" | "completed" | "no_show";
export type Interview = {
  id: string; requestId: string; requestState: RequestState; candidate: { id: string; fileNo: string; name: string };
  employer: { id: string; name: string }; startsAt: string; localStart: string; timezone: string; durationMin: number;
  method: "video" | "phone" | "in_person"; place: string | null; interviewer: string | null; notes: string | null;
  state: InterviewState; stateReason: string | null; conflictOverride: string | null; createdAt: string; createdByName: string; version: number;
};
export const INTERVIEW_TONE: Record<InterviewState, Tone> = {
  proposed: "warning", confirmed: "info", reschedule_requested: "attention", cancelled: "neutral", completed: "success", no_show: "danger",
};
export type ReviewState = "pending" | "needs_replacement" | "accepted" | "rejected";
export type EmployerDocument = {
  id: string; requestId: string; kind: "contract" | "visa" | "work_permit" | "other"; versionNo: number; supersedes: string | null;
  fileName: string; contentType: string; byteSize: number; scanState: "passed" | "blocked"; scanNote: string | null;
  reviewState: ReviewState; reviewReason: string | null; reviewedAt: string | null; reviewedByName: string | null;
  uploadedAt: string; uploadedByName: string; uploadedVia?: "staff" | "portal";
};
export const REVIEW_TONE: Record<ReviewState, Tone> = { pending: "warning", needs_replacement: "attention", accepted: "success", rejected: "danger" };
