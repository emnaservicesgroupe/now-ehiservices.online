// Partner price rules and price agreements (blueprint §12). Amounts are decimal strings from the server, never floats.

export type PriceRule = {
  id: string; legalEntityId: string; partnerKind: "agency" | "employer"; direction: "sale" | "cost";
  partner: { id: string; name: string }; mode: "priced" | "free"; amount: string | null; currency: string;
  job: { id: string; title: string } | null; destinationCountry: string | null; department: { id: string; name: string } | null;
  profession: string | null; level: "offer" | "criteria" | "default"; validFrom: string; validTo: string | null;
  status: "active" | "inactive"; agreementRef: string | null; notes: string | null; createdByName: string | null; version: number;
};
type Side = { state: string; ruleId?: string | null; amount?: number | null; currency?: string | null; conflictRuleIds?: string[] | null; visible?: boolean };
export type PriceSuggestion = {
  context: { jobId: string | null; country: string | null; profession: string | null; on: string; hasAgency: boolean };
  sale: Side; cost: Side;
};
export type PriceAgreement = {
  id: string; current: boolean; pricedOn: string; jobId: string | null; destinationCountry: string | null; profession: string | null;
  sale: { state: "none" | "unset" | "priced"; amount: string | null; currency: string | null; overridden: boolean; visible: boolean };
  cost: { state: "unset" | "free" | "paid" | "set"; amount: string | null; currency: string | null; overridden: boolean; visible: boolean };
  margin: { state: "hidden" | "incomplete" | "currency_mismatch" | "ok"; amount: string | null; currency: string | null };
  reason: string | null; createdByName: string | null; createdAt: string;
};

/** Format a decimal string without turning it into a float (grouping only, 2 decimals kept as given). */
export function money(amount: string | number | null | undefined, currency: string | null | undefined): string {
  if (amount === null || amount === undefined || !currency) return "—";
  const [int, frac = "00"] = String(amount).split(".");
  const grouped = int!.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${grouped}.${frac.padEnd(2, "0").slice(0, 2)} ${currency}`;
}

/** A calendar day (YYYY-MM-DD) shown as a day, with no time and no time-zone shift. */
export const day = (iso: string, locale: string) =>
  new Intl.DateTimeFormat(locale === "ar" ? "ar-u-nu-latn" : "en-GB", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`));
