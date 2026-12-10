import type { HeadlineApplication } from "./applications";
export type Sex = "male" | "female" | "unknown";
export type Candidate = {
  id: string; fileNo: string; legalEntityId: string; givenNames: string; familyName: string; sex: Sex;
  departmentId: string | null; creatorUserId: string; ownerUserId: string | null; assigneeUserId: string | null;
  archivedAt: string | null; createdAt: string; updatedAt: string; version: number;
  /** Set when this file was merged into another (the surviving file). The file is then archived. */
  mergedInto?: string | null;
  dateOfBirth: string | null; fatherGivenNames: string | null; fatherFamilyName: string | null;
  motherGivenNames: string | null; motherFamilyName: string | null; destinationCountry: string | null;
  profession: string | null; nationality: string | null; passportExpiry: string | null;
  /** Only present in list responses. null = not submitted to any employer (or not allowed to see applications). */
  employerApplication?: HeadlineApplication | null;
  /** Only in list responses: id of the latest photo (the thumbnail cache key), or null. */
  photoId?: string | null;
};
export type CandidatePage = { items: Candidate[]; total: number; sexCounts: { male: number; female: number; unknown: number; all: number }; nextCursor: string | null };
export type Entity = { id: string; name: string };

/** What the person edits: plain strings ("" = not set). */
export type Draft = {
  givenNames: string; familyName: string; sex: Sex;
  dateOfBirth: string; fatherGivenNames: string; fatherFamilyName: string; motherGivenNames: string; motherFamilyName: string; destinationCountry: string;
  profession: string; nationality: string; passportExpiry: string;
};
export const emptyDraft = (): Draft => ({ givenNames: "", familyName: "", sex: "unknown", dateOfBirth: "", fatherGivenNames: "", fatherFamilyName: "", motherGivenNames: "", motherFamilyName: "", destinationCountry: "", profession: "", nationality: "", passportExpiry: "" });
export const toDraft = (c: Candidate): Draft => ({
  givenNames: c.givenNames, familyName: c.familyName, sex: c.sex, dateOfBirth: c.dateOfBirth ?? "",
  fatherGivenNames: c.fatherGivenNames ?? "", fatherFamilyName: c.fatherFamilyName ?? "", motherGivenNames: c.motherGivenNames ?? "", motherFamilyName: c.motherFamilyName ?? "",
  destinationCountry: c.destinationCountry ?? "", profession: c.profession ?? "", nationality: c.nationality ?? "", passportExpiry: c.passportExpiry ?? "",
});
const orNull = (v: string) => (v.trim() === "" ? null : v.trim());
/** Request body fields for create/update. Empty optional fields are sent as null so they can also be CLEARED. */
export const draftPayload = (d: Draft) => ({
  givenNames: d.givenNames, familyName: d.familyName, sex: d.sex,
  dateOfBirth: orNull(d.dateOfBirth), fatherGivenNames: orNull(d.fatherGivenNames), fatherFamilyName: orNull(d.fatherFamilyName),
  motherGivenNames: orNull(d.motherGivenNames), motherFamilyName: orNull(d.motherFamilyName), destinationCountry: orNull(d.destinationCountry),
  profession: orNull(d.profession), nationality: orNull(d.nationality), passportExpiry: orNull(d.passportExpiry),
});

/** Today's date in the business time zone (Tirana), as YYYY-MM-DD. */
export const tiranaToday = (now = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Tirane", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
/** The date `months` later, the day clamped to the end of a shorter month (31 Jul + 7 months = 29 Feb, like the database does). */
export const addMonths = (iso: string, months: number) => {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const total = (m - 1) + months;
  const ny = y + Math.floor(total / 12), nm = ((total % 12) + 12) % 12;
  const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return `${ny}-${String(nm + 1).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
};
export type PassportState = "expired" | "soon" | "ok" | "missing";
/** expired = the printed date has passed; soon = within 7 months (the first reminder threshold, docs/01); same rule as the list filter. */
export const passportState = (expiry: string | null, today = tiranaToday()): PassportState =>
  !expiry ? "missing" : expiry < today ? "expired" : expiry <= addMonths(today, 7) ? "soon" : "ok";
