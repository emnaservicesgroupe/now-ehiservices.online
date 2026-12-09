import { add, isNegative, negate, sub, zero, type Money } from "./money";

/**
 * Per-deal financial position (BR-34). Inputs are CONFIRMED amounts only:
 * pending requests and "due" milestones are never passed in (BR-33).
 * All amounts must share one currency; mixed currencies throw upstream.
 */
export type DealInput = Readonly<{
  contractedSale: Money; // agency sale or approved direct-candidate price (never both, BR-35)
  supplierCost: Money; // employer/supplier buying cost; explicit zero = Free, unset must not reach here
  otherDirectCosts?: Money; // recruiter cost, direct expenses, expected commission
  incomingConfirmed: Money; // net confirmed receipts from the payer
  outgoingConfirmed: Money; // net confirmed payments to the supplier
}>;

export type DealSummary = Readonly<{
  receivable: Money; // sale − incoming (negative ⇒ credit owed back)
  payable: Money; // cost − outgoing (negative ⇒ supplier overpaid)
  expectedMargin: Money; // sale − supplier − other (expectation, not cash)
  netCash: Money; // incoming − outgoing (actual)
  customerCredit: Money; // overpayment held as credit (never hidden)
  supplierOverpaid: Money;
}>;

export function summarizeDeal(d: DealInput): DealSummary {
  const cur = d.contractedSale.currency;
  const other = d.otherDirectCosts ?? zero(cur);
  const receivable = sub(d.contractedSale, d.incomingConfirmed);
  const payable = sub(d.supplierCost, d.outgoingConfirmed);
  return {
    receivable,
    payable,
    expectedMargin: sub(sub(d.contractedSale, d.supplierCost), other),
    netCash: sub(d.incomingConfirmed, d.outgoingConfirmed),
    customerCredit: isNegative(receivable) ? negate(receivable) : zero(cur),
    supplierOverpaid: isNegative(payable) ? negate(payable) : zero(cur),
  };
}

/** A price component is explicit: unset is NOT zero (BR-31). */
export type PriceComponent =
  | Readonly<{ state: "unset" }>
  | Readonly<{ state: "free"; currency: Money["currency"] }>
  | Readonly<{ state: "priced"; amount: Money }>;

export function componentAmount(c: PriceComponent): Money | null {
  if (c.state === "unset") return null; // render as "Price Not Set"; blocks agreement approval
  if (c.state === "free") return zero(c.currency);
  return c.amount;
}

export const totalOf = (items: readonly Money[], start: Money): Money => items.reduce(add, start);
