/** Field-level control (docs/04 §5). Denied fields are ABSENT from output — never null. */

export type FieldClass =
  | "public"
  | "opaque"
  | "contact"
  | "identity"
  | "financial_sale"
  | "financial_cost"
  | "margin"
  | "salary"
  | "internal_note";

export type FieldMap<T> = Readonly<Record<keyof T & string, FieldClass>>;

/** Allow-list projection. A field with no declared class is denied (deny-by-default). */
export function project<T extends Record<string, unknown>>(
  record: T,
  classes: Partial<FieldMap<T>>,
  allowed: ReadonlySet<FieldClass>,
): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(record) as (keyof T & string)[]) {
    const cls = classes[key];
    if (cls !== undefined && allowed.has(cls)) out[key] = record[key];
  }
  return out;
}

const S = (...c: FieldClass[]): ReadonlySet<FieldClass> => new Set(c);

/** Baseline class access per principal kind; staff access is further narrowed by permissions. */
export const FIELD_ACCESS = {
  guest: S("public", "opaque"),
  employer: S("public", "opaque"), // + named fields via a disclosure grant (handled by caller)
  agency: S("public", "financial_sale"), // own agency only; never contact of candidates/cost/margin
  candidate: S("public", "contact", "identity"), // own record only
  staff: S("public", "opaque", "contact", "internal_note"),
  staff_identity: S("public", "opaque", "contact", "identity", "internal_note"),
  finance: S("public", "opaque", "financial_sale", "financial_cost", "margin"),
  owner: S("public", "opaque", "contact", "identity", "financial_sale", "financial_cost", "margin", "salary", "internal_note"),
} as const satisfies Record<string, ReadonlySet<FieldClass>>;

export type Principal = keyof typeof FIELD_ACCESS;
