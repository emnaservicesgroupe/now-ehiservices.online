import type { HeadlineApplication } from "./applications";
export type Sex = "male" | "female" | "unknown";
export type Candidate = {
  id: string; fileNo: string; legalEntityId: string; givenNames: string; familyName: string; sex: Sex;
  departmentId: string | null; creatorUserId: string; ownerUserId: string | null; assigneeUserId: string | null;
  archivedAt: string | null; createdAt: string; updatedAt: string; version: number;
  /** Only present in list responses. null = not submitted to any employer (or not allowed to see applications). */
  employerApplication?: HeadlineApplication | null;
};
export type CandidatePage = { items: Candidate[]; total: number; nextCursor: string | null };
export type Entity = { id: string; name: string };
