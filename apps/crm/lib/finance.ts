// Invoices, credit notes, supplier bills, payments and allocations (blueprint §13). Amounts are decimal strings from the
// server, never floats, and are never added across currencies.

export type PartyKind = "agency" | "employer" | "candidate" | "supplier";
export type DocKind = "sales_invoice" | "credit_note" | "supplier_bill" | "supplier_credit";
export type DocStatus = "draft" | "submitted" | "approved" | "posted" | "voided" | "discarded";
export type PaymentStatus = "recorded" | "confirmed" | "reversed" | "discarded";
export type Side = "receivable" | "payable";
export type Party = { kind: PartyKind; id: string; name: string | null };

export type Allocation = {
  id: string; paymentId: string; paymentNumber: string | null; documentId: string; documentNumber: string | null; documentKind: DocKind;
  amount: string; currency: string; status: "active" | "reversed"; createdAt: string; reversedAt: string | null; reason: string | null;
  createdByName: string | null;
};
export type FinanceDocument = {
  id: string; legalEntityId: string; kind: DocKind; side: Side; number: string | null; status: DocStatus; docDate: string; dueDate: string | null;
  party: Party; currency: string; memo: string; externalRef: string | null; creditFor: { id: string; number: string | null } | null;
  applicationId: string | null; priceAgreementId: string | null; total: string; openAmount: string; journalEntryId: string | null;
  voidEntryId: string | null; reason: string | null; createdAt: string; postedAt: string | null; createdByName: string | null;
  approvedByName: string | null; postedByName: string | null; version: number;
  lines?: Array<{ id: string; lineNo: number; account: { id: string; code: string; name: string }; description: string; amount: string }>;
  credits?: Array<{ id: string; number: string | null; status: DocStatus; total: string }>;
  allocations?: Allocation[];
};
export type Payment = {
  id: string; legalEntityId: string; direction: "received" | "paid"; side: Side; number: string | null; status: PaymentStatus; payDate: string;
  party: Party; currency: string; amount: string; unallocated: string; cashAccount: { id: string; name: string | null };
  reference: string | null; memo: string | null; journalEntryId: string | null; reverseEntryId: string | null; reason: string | null;
  createdAt: string; confirmedAt: string | null; createdByName: string | null; confirmedByName: string | null; version: number;
  allocations?: Allocation[];
};
export type Supplier = { id: string; name: string; country: string | null; notes: string | null; active: boolean };
export type FinanceSettings = { receivableAccount: { id: string; name: string }; payableAccount: { id: string; name: string }; updatedAt: string } | null;

export const sideOf = (k: DocKind): Side => (k === "sales_invoice" || k === "credit_note" ? "receivable" : "payable");

/** Which documents a payment may settle: money in settles invoices and supplier credits; money out settles credit notes and bills. */
export const settles = (p: Pick<Payment, "direction" | "side">, d: Pick<FinanceDocument, "kind" | "side" | "creditFor">) =>
  d.side === p.side && !d.creditFor &&
  (p.direction === "received" ? d.kind === "sales_invoice" || d.kind === "supplier_credit" : d.kind === "credit_note" || d.kind === "supplier_bill");
