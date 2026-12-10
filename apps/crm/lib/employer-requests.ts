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
