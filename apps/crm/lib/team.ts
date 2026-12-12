export type ScopeKind = "all" | "department" | "created" | "assigned" | "agency";

export type TeamGrant = {
  id: string; permission: string; scopeKind: ScopeKind; scopeRef: string | null; scopeName: string | null; createdAt: string;
};
export type TeamAccount = {
  id: string; email: string; displayName: string; isOwner: boolean; status: "active" | "disabled"; createdAt: string;
  hasPassword: boolean; setupLinkUntil: string | null; agency: { id: string; name: string } | null; grants: TeamGrant[];
};
export type TeamOverview = {
  departments: { id: string; name: string }[]; agencies: { id: string; name: string }[]; accounts: TeamAccount[];
};
export type SetupLink = { id: string; setupCode: string; setupUntil: string };

/** Permissions the owner hands out most. Owner-only ones (approvals, permission management) are refused by the server. */
export const PERMISSIONS = [
  "candidate:view", "candidate:create", "candidate:update", "candidate:share", "candidate:export", "candidate:export_contacts",
  "employer:view", "job:view", "job:create", "job:update", "job:approve", "chat:use", "chat:group", "employer_request:view", "interview:manage",
  "agency:view", "recruiter:view", "inquiry:view", "duplicate:review",
  "price:view_sale", "ledger:view", "ledger:create", "report:view", "salary:view",
] as const;

export const SCOPES: ScopeKind[] = ["department", "all", "created", "assigned", "agency"];

/** The page the person opens to choose their password. The code is shown only right after it is made. */
export const setupUrl = (code: string) => `${typeof window === "undefined" ? "" : window.location.origin}/setup/${code}`;
