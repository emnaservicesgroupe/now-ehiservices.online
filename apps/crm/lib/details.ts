/** Localised country name from an ISO code (falls back to the code). */
export function countryName(code: string, locale: string): string {
  try { return new Intl.DisplayNames([locale], { type: "region" }).of(code) ?? code; } catch { return code; }
}

export type ContactKind = "phone" | "whatsapp" | "email";
export type CandidateContact = {
  id: string; candidateId: string; kind: ContactKind; value: string; valueNormalized: string; scope: "personal" | "agency_official";
  isPrimary: boolean; verifiedAt: string | null; archivedAt: string | null; createdAt: string; version: number;
  otherCandidatesWithSameValue: number; possibleDuplicateElsewhere: boolean;
};
export type Passport = {
  id: string; candidateId: string; numberMasked: string; issuingCountry: string; authority: string | null;
  issueDate: string | null; expiryDate: string; expiryConfirmed: boolean; expired: boolean; expiresSoon: boolean;
  verificationStatus: "unverified" | "verified" | "rejected"; verifiedBy: string | null; verifiedAt: string | null;
  isCurrent: boolean; archivedAt: string | null; createdAt: string; version: number;
};
/** ISO day plus whole calendar years. 29 February lands on 28 February in a non-leap year (Date would roll to 1 March). */
export function addYears(iso: string, years: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return "";
  const y = Number(m[1]) + years, mo = Number(m[2]), d = Number(m[3]);
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return `${String(y).padStart(4, "0")}-${m[2]}-${String(Math.min(d, last)).padStart(2, "0")}`;
}
/** Passports are suggested to expire 5 calendar years after issue (a suggestion only: it must be checked against the passport). */
export const PASSPORT_SUGGESTED_YEARS = 5;

/** Father and mother are fields on the candidate (I-Form); this list holds the rest of the family. */
export type Relation = "spouse" | "child" | "sibling" | "other";
export const RELATIONS: readonly Relation[] = ["spouse", "child", "sibling", "other"];
export type FamilyMember = {
  id: string; candidateId: string; relation: Relation; givenNames: string; familyName: string | null; dob: string | null;
  birthPlace: string | null; gender: "male" | "female" | "unknown"; inCare: boolean; asPrinted: boolean;
  archivedAt: string | null; createdAt: string; version: number;
};
export type CandidateDetails = {
  contacts: CandidateContact[]; passports: Passport[]; family: FamilyMember[];
  can: { edit: boolean; revealPassportNumber: boolean; verifyPassport: boolean };
};

/** Countries that issue our candidates' passports (any ISO code is accepted by the API). */
export const PASSPORT_COUNTRIES = [
  "AL", "XK", "MK", "RS", "ME", "BA", "MD", "UA", "TN", "DZ", "MA", "EG", "LY", "TR", "IN", "NP", "BD", "PK", "LK", "PH", "UZ", "KG", "GE", "AM",
] as const;
export const passportCountries = (locale: string) =>
  [...PASSPORT_COUNTRIES].map((c) => ({ code: c, name: countryName(c, locale) })).sort((a, b) => a.name.localeCompare(b.name, locale));

export const passportTone = (p: Passport) =>
  (p.expired || p.verificationStatus === "rejected" ? "danger" : p.expiresSoon ? "warning" : p.verificationStatus === "verified" ? "success" : "neutral") as
    "danger" | "warning" | "success" | "neutral";

/** Whole years between a birth date and today, or null. */
export function age(dob: string | null): number | null {
  if (!dob) return null;
  const b = new Date(`${dob}T00:00:00Z`), n = new Date();
  let a = n.getUTCFullYear() - b.getUTCFullYear();
  if (n.getUTCMonth() < b.getUTCMonth() || (n.getUTCMonth() === b.getUTCMonth() && n.getUTCDate() < b.getUTCDate())) a--;
  return a;
}
