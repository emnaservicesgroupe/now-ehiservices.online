import type { HeadlineApplication } from "./applications";
export type Sex = "male" | "female" | "unknown";
export type Candidate = {
  id: string; fileNo: string; legalEntityId: string; givenNames: string; familyName: string; sex: Sex;
  departmentId: string | null; creatorUserId: string; ownerUserId: string | null; assigneeUserId: string | null;
  archivedAt: string | null; createdAt: string; updatedAt: string; version: number;
  dateOfBirth: string | null; fatherGivenNames: string | null; fatherFamilyName: string | null;
  motherGivenNames: string | null; motherFamilyName: string | null; destinationCountry: string | null;
  /** Only present in list responses. null = not submitted to any employer (or not allowed to see applications). */
  employerApplication?: HeadlineApplication | null;
  /** Only in list responses: id of the latest photo (the thumbnail cache key), or null. */
  photoId?: string | null;
};
export type CandidatePage = { items: Candidate[]; total: number; nextCursor: string | null };
export type Entity = { id: string; name: string };

/** What the person edits: plain strings ("" = not set). */
export type Draft = {
  givenNames: string; familyName: string; sex: Sex;
  dateOfBirth: string; fatherGivenNames: string; fatherFamilyName: string; motherGivenNames: string; motherFamilyName: string; destinationCountry: string;
};
export const emptyDraft = (): Draft => ({ givenNames: "", familyName: "", sex: "unknown", dateOfBirth: "", fatherGivenNames: "", fatherFamilyName: "", motherGivenNames: "", motherFamilyName: "", destinationCountry: "" });
export const toDraft = (c: Candidate): Draft => ({
  givenNames: c.givenNames, familyName: c.familyName, sex: c.sex, dateOfBirth: c.dateOfBirth ?? "",
  fatherGivenNames: c.fatherGivenNames ?? "", fatherFamilyName: c.fatherFamilyName ?? "", motherGivenNames: c.motherGivenNames ?? "", motherFamilyName: c.motherFamilyName ?? "",
  destinationCountry: c.destinationCountry ?? "",
});
const orNull = (v: string) => (v.trim() === "" ? null : v.trim());
/** Request body fields for create/update. Empty optional fields are sent as null so they can also be CLEARED. */
export const draftPayload = (d: Draft) => ({
  givenNames: d.givenNames, familyName: d.familyName, sex: d.sex,
  dateOfBirth: orNull(d.dateOfBirth), fatherGivenNames: orNull(d.fatherGivenNames), fatherFamilyName: orNull(d.fatherFamilyName),
  motherGivenNames: orNull(d.motherGivenNames), motherFamilyName: orNull(d.motherFamilyName), destinationCountry: orNull(d.destinationCountry),
});
