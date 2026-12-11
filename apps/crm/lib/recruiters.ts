// Recruitment companies (paid per candidate) and the source of a candidate. Mirrors apps/api/src/recruiters.ts.
export const BALANCE_DUE = ["contract_signed", "visa_received", "travelled", "other"] as const;
export type BalanceDue = (typeof BALANCE_DUE)[number];

export type RecruiterDeal = {
  id: string; costPerCandidate: string | null; currency: string | null; advance: string | null; balanceDue: BalanceDue; validFrom: string;
};
export type Recruiter = {
  id: string; name: string; country: string; city: string | null; contactPerson: string | null; phone: string | null; email: string | null;
  notes: string | null; status: "active" | "inactive"; version: number; candidates: number; deal: RecruiterDeal | null;
};
export type DealHistory = {
  id: string; costPerCandidate: string; currency: string; advance: string; balanceDue: BalanceDue; validFrom: string; validTo: string | null;
  notes: string | null; createdByName: string | null; createdAt: string;
};
export type CandidateSource = {
  kind: "agency" | "recruiter" | "employer" | "direct";
  partner: { id: string; name: string; country: string | null } | null;
  costState: "none" | "free" | "unset" | "hidden" | "set";
  cost: string | null; advance: string | null; balance: string | null; currency: string | null; balanceDue: BalanceDue | null;
  costReason: string | null; costSetAt: string | null; costSetBy: string | null; canSeeCost: boolean;
};
