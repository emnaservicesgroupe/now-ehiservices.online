// Owner price list per country and service, and service requests with a locked price (Mohamed's §15 and the Work Inside
// Albania pricing rule). Amounts are decimal strings from the server; the CRM never computes what is owed.

export const SERVICE_KINDS = ["employment", "tourism", "study", "family", "residence", "other"] as const;
export type ServiceKind = (typeof SERVICE_KINDS)[number];
export const PAY_METHODS = ["cash", "bank_transfer", "card", "mobile_money", "other"] as const;
export type PayMethod = (typeof PAY_METHODS)[number];

export type Service = {
  id: string; country: string; kind: ServiceKind; name: string; departmentId: string | null; status: "active" | "inactive"; version: number;
  price: { id: string; candidatePrice: string; agencyPrice: string | null; currency: string; requiredAdvance: string | null; validFrom: string } | null;
};
export type ServicePrice = {
  id: string; candidatePrice: string; agencyPrice: string | null; currency: string; requiredAdvance: string | null;
  validFrom: string; validTo: string | null; notes: string | null; createdByName: string | null; createdAt: string;
};
export type OrderPayment = {
  id: string; number: string | null; status: "recorded" | "confirmed" | "voided" | "reversed"; direction: "received" | "paid"; payDate: string;
  amount: string; currency: string; method: PayMethod | null; reference: string | null;
  receivedByName: string | null; createdByName: string | null; confirmedByName: string | null; version: number;
};
export type ServiceOrder = {
  id: string; number: string; candidateId: string; legalEntityId: string;
  service: { id: string; name: string; country: string; kind: ServiceKind };
  payer: "candidate" | "agency"; agency: { id: string; name: string | null } | null;
  priceSet: boolean; agreedPrice: string | null; currency: string | null; requiredAdvance: string | null;
  confirmedPaid: string; pendingPaid: string; remaining: string | null; paidInFull: boolean;
  status: "draft" | "submitted" | "cancelled"; responsible: { id: string; name: string | null }; createdByName: string | null;
  createdAt: string; version: number; payments: OrderPayment[];
  priceChanges: Array<{ from: string | null; to: string; currency: string; reason: string; at: string; byName: string | null }>;
};
export type CashAccount = { id: string; code: string; name: string };
