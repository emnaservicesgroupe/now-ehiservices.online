// The double-entry ledger (blueprint §13). Amounts are decimal strings from the server, never floats.

export type LedgerAccount = { id: string; code: string; name: string; kind: "asset" | "liability" | "equity" | "income" | "expense"; active: boolean };
export type LedgerPeriod = { id: string; startsOn: string; endsOn: string; status: "open" | "closed"; version: number };
export type EntryStatus = "draft" | "submitted" | "approved" | "posted" | "reversed" | "discarded";
export type EntryLine = {
  id: string; lineNo: number; account: { id: string; code: string; name: string }; debit: string; credit: string; currency: string;
  party: { kind: "agency" | "employer" | "candidate"; id: string; name: string | null } | null; description: string | null;
};
export type JournalEntry = {
  id: string; legalEntityId: string; entryNo: string | null; entryDate: string; memo: string; status: EntryStatus;
  sourceType: "manual" | "price_agreement" | "reversal"; reversalOf: string | null; reversedBy: string | null; reason: string | null;
  createdByName: string | null; approvedByName: string | null; postedByName: string | null; createdAt: string; postedAt: string | null;
  totals: Array<{ currency: string; debit: string; credit: string }>; unbalancedCurrencies: string[]; version: number; lines?: EntryLine[];
};
export type TrialRow = { account: { id: string; code: string; name: string; kind: LedgerAccount["kind"] }; currency: string; debit: string; credit: string; balance: string };

/** Sum decimal strings exactly, in cents, for the live totals of the entry form. */
export function cents(v: string): number {
  const m = /^\s*(\d{1,12})(?:\.(\d{1,2}))?\s*$/.exec(v);
  if (!m) return 0;
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
}
export const fromCents = (c: number) => `${Math.floor(Math.abs(c) / 100)}.${String(Math.abs(c) % 100).padStart(2, "0")}`;
