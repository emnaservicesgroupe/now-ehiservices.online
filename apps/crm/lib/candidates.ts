export type Sex = "male" | "female" | "unknown";
export type Candidate = {
  id: string; fileNo: string; legalEntityId: string; givenNames: string; familyName: string; sex: Sex;
  departmentId: string | null; creatorUserId: string; ownerUserId: string | null; assigneeUserId: string | null;
  archivedAt: string | null; createdAt: string; updatedAt: string; version: number;
};
export type CandidatePage = { items: Candidate[]; total: number; nextCursor: string | null };
export type Entity = { id: string; name: string };
