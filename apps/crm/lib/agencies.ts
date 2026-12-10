import type { Tone } from "@globe-bridge/ui";

export type AgencyStatus = "draft" | "active" | "suspended" | "archived";
export type Agency = {
  id: string; legalEntityId: string; name: string; country: string; city: string | null; address: string | null;
  contactPerson: string | null; phone: string | null; whatsapp: string | null; email: string | null; website: string | null; notes: string | null;
  status: AgencyStatus; owner: { id: string; name: string } | null; creatorName: string | null; needsReview: boolean;
  nextFollowUp: string | null; lastChange: string | null; candidateCount: number; createdAt: string; updatedAt: string; version: number;
};
export type FollowUp = {
  id: string; agency: { id: string; name: string }; assignee: { id: string; name: string } | null;
  dueAt: string; purpose: string; state: "open" | "done" | "cancelled"; outcome: string | null;
  createdAt: string; closedAt: string | null; version: number;
};
export type AgencyEvent = { id: string; kind: "created" | "details" | "contacts" | "status" | "owner"; reason: string | null; at: string; actor: string; detail: Record<string, unknown> };
export type CandidateAgency = {
  id: string; name: string; country: string; status: AgencyStatus; responsibleName: string | null;
  contactsVisible: boolean; phone: string | null; whatsapp: string | null; email: string | null;
} | null;

export const STATUS_TONE: Record<AgencyStatus, Tone> = { draft: "neutral", active: "success", suspended: "warning", archived: "done" };

/** Overdue when its Tirana day is before today's Tirana day. */
export const isOverdue = (dueAt: string, today: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Tirane", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(dueAt)) < today;
