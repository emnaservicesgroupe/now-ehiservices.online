import type { Grant, Scope } from "./policy";

/**
 * Default permissions of the staff roles for CANDIDATE DOCUMENTS (owner decision D-42, docs/10).
 * Three separate permissions: see a candidate's documents, add one, review one (verify / reject).
 * Everything not listed is denied. The owner needs no preset: the owner always holds every permission.
 *
 * These are the starting grants the staff-and-roles screen applies when someone is given a role; the owner can still
 * add or remove single grants for one person. Agencies, employers and candidates get document access later,
 * through their own portals — never through these presets.
 */
export const DOCUMENT_PERMISSIONS = ["document:view", "document:upload", "document:review"] as const;
export type DocumentPermission = (typeof DOCUMENT_PERMISSIONS)[number];

export const DOCUMENT_ROLES = [
  "administrator", "department_manager", "recruitment_manager", "recruiter", "visa_officer",
  "inside_albania_officer", "accountant", "finance_manager", "auditor",
] as const;
export type DocumentRole = (typeof DOCUMENT_ROLES)[number];

/** Where the role's scope comes from: the whole legal entity, one department, or only the person's own files. */
export type RoleContext = Readonly<{ entityId?: string; departmentId?: string }>;

type Preset = Readonly<{ scope: "entity" | "department" | "own" | "assigned"; permissions: readonly DocumentPermission[] }>;

const PRESETS: Readonly<Record<DocumentRole, Preset | null>> = {
  administrator: { scope: "entity", permissions: ["document:view", "document:upload", "document:review"] },
  department_manager: { scope: "department", permissions: ["document:view", "document:upload", "document:review"] },
  recruitment_manager: { scope: "department", permissions: ["document:view", "document:upload", "document:review"] },
  // Recruiters add documents but do not judge them: nobody both uploads and approves the same paper.
  recruiter: { scope: "own", permissions: ["document:view", "document:upload"] },
  // Review is limited to the visa file in practice, but the system cannot yet restrict it by document type.
  visa_officer: { scope: "assigned", permissions: ["document:view", "document:upload", "document:review"] },
  inside_albania_officer: { scope: "assigned", permissions: ["document:view", "document:upload"] },
  // Accounting never sees identity papers by default (docs/04 §3).
  accountant: null,
  finance_manager: null,
  // Auditors read only what they are explicitly granted, and have no download by default.
  auditor: null,
};

const scopesFor = (p: Preset, ctx: RoleContext): Scope[] => {
  switch (p.scope) {
    case "entity":
      if (!ctx.entityId) throw new Error("this role needs the legal entity it applies to");
      return [{ kind: "entity", entityId: ctx.entityId }];
    case "department":
      if (!ctx.departmentId) throw new Error("this role needs the department it applies to");
      return [{ kind: "department", departmentId: ctx.departmentId }];
    case "own": return [{ kind: "created" }, { kind: "assigned" }];
    case "assigned": return [{ kind: "assigned" }];
  }
};

/** The grants a role starts with for documents. Empty for roles that get none. */
export function documentGrantsForRole(role: DocumentRole, ctx: RoleContext = {}): Grant[] {
  const preset = PRESETS[role];
  if (!preset) return [];
  const scopes = scopesFor(preset, ctx);
  return preset.permissions.flatMap((permission) => scopes.map((scope) => ({ permission, scope })));
}
