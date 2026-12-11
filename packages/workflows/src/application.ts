/**
 * Employer-application state machine — the single definition used by the API (pre-validation, error messages) and the UI
 * (which statuses to offer). PostgreSQL holds the AUTHORITATIVE copy (table application_transitions, enforced by a trigger so
 * no code path can bypass it); a parity test fails the build if the two ever differ.
 *
 * "Applied" is created only when a candidate is officially submitted to an employer. Merely choosing an employer creates nothing.
 */
export const APPLICATION_STATUSES = [
  "applied", "waiting_review", "interview_scheduled", "interview_completed", "documents_required",
  "accepted", "contract_signed", "visa_applied", "visa_received", "visa_refused", "travelled",
  "rejected", "on_hold", "withdrawn", "cancelled",
] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

/** Moving INTO one of these requires a written reason (docs: rejected/withdrawn/cancelled must be explained). */
export const REASON_REQUIRED: ReadonlySet<ApplicationStatus> = new Set(["rejected", "visa_refused", "withdrawn", "cancelled"]);

/** The procedure after the employer accepts (0024): contract, visa, travel. Only these can hold the primary application. */
export const ACCEPTED_OR_LATER: ReadonlySet<ApplicationStatus> = new Set(["accepted", "contract_signed", "visa_applied", "visa_received", "travelled"]);
const EXITS: ApplicationStatus[] = ["on_hold", "withdrawn", "cancelled"];

const ALL_ACTIVE: ApplicationStatus[] = ["waiting_review", "interview_scheduled", "interview_completed", "documents_required", "accepted", "rejected", "on_hold", "withdrawn", "cancelled"];
const without = (...x: ApplicationStatus[]) => ALL_ACTIVE.filter((s) => !x.includes(s));

/** Allowed ordinary transitions. Terminal states (rejected, visa_refused, travelled, withdrawn, cancelled) have none: only an owner correction can leave them. */
export const TRANSITIONS: Readonly<Record<ApplicationStatus, readonly ApplicationStatus[]>> = {
  applied: ALL_ACTIVE,
  waiting_review: without("waiting_review"),
  interview_scheduled: ["interview_completed", "accepted", "rejected", "on_hold", "withdrawn", "cancelled"],
  interview_completed: ["accepted", "rejected", "on_hold", "withdrawn", "cancelled"],
  documents_required: ["waiting_review", "rejected", "on_hold", "withdrawn", "cancelled"],
  accepted: ["contract_signed", "visa_applied", ...EXITS],
  contract_signed: ["visa_applied", ...EXITS],
  visa_applied: ["visa_received", "visa_refused", ...EXITS],
  visa_received: ["travelled", ...EXITS],
  on_hold: ["waiting_review", "interview_scheduled", "accepted", "contract_signed", "visa_applied", "withdrawn", "cancelled"],
  visa_refused: [],
  travelled: [],
  rejected: [],
  withdrawn: [],
  cancelled: [],
};

export const canTransition = (from: ApplicationStatus, to: ApplicationStatus): boolean => TRANSITIONS[from].includes(to);
export const isTerminal = (s: ApplicationStatus): boolean => TRANSITIONS[s].length === 0;
