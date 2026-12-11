/**
 * Central policy engine (docs/04). Pure functions; the API turns the same rules into SQL
 * scope predicates and RLS policies. Default = DENY.
 */

export type Permission = string; // "resource:action", wildcard "resource:*" allowed in grants

/** Never delegable, never held by a non-owner (BR-21/22, C-05). */
export const OWNER_ONLY: ReadonlySet<Permission> = new Set([
  "reservation:approve",
  "disclosure:approve",
  "permission:manage",
  "candidate:reassign",
  "inquiry:assign",
  "price:manage",
  "price:apply_settlement",
  "ledger:manage",
  "ledger:reopen",
]);

export type Scope =
  | { kind: "all" }
  | { kind: "entity"; entityId: string }
  | { kind: "department"; departmentId: string }
  | { kind: "assigned" } // records where actor is assignee or owner
  | { kind: "created" }
  | { kind: "shared" } // records explicitly shared with the actor
  | { kind: "agency"; agencyId: string }
  | { kind: "record"; resourceId: string };

export type Grant = Readonly<{
  permission: Permission;
  scope: Scope;
  expiresAt?: Date;
  revoked?: boolean;
  /** Set on delegated grants; validity depends on the grantor still holding authority. */
  delegatedFrom?: string;
}>;

export type Actor = Readonly<{
  id: string;
  isOwner: boolean;
  disabled?: boolean;
  grants: readonly Grant[];
}>;

export type ResourceRef = Readonly<{
  type: string;
  id: string;
  entityId?: string;
  departmentId?: string;
  assigneeId?: string;
  ownerId?: string;
  creatorId?: string;
  agencyId?: string;
  sharedWith?: readonly string[];
}>;

export type PolicyContext = Readonly<{
  now?: Date;
  /** Resolve a grantor so delegated grants can be re-validated at use time. */
  resolveActor?: (id: string) => Actor | undefined;
}>;

export function scopeMatches(scope: Scope, actor: Actor, res: ResourceRef): boolean {
  switch (scope.kind) {
    case "all": return true;
    case "entity": return res.entityId === scope.entityId;
    case "department": return res.departmentId === scope.departmentId;
    case "assigned": return res.assigneeId === actor.id || res.ownerId === actor.id;
    case "created": return res.creatorId === actor.id;
    case "shared": return res.sharedWith?.includes(actor.id) ?? false;
    case "agency": return res.agencyId === scope.agencyId;
    case "record": return res.id === scope.resourceId;
  }
}

const permissionCovers = (held: Permission, wanted: Permission): boolean =>
  held === wanted ||
  held === "*:*" ||
  (held.endsWith(":*") && !held.startsWith("*") && wanted.startsWith(held.slice(0, -1)));

const isLive = (g: Grant, now: Date): boolean =>
  !g.revoked && (g.expiresAt === undefined || g.expiresAt.getTime() > now.getTime());

/** Conservative containment: `all` covers anything; otherwise scopes must be identical. */
export function scopeCovers(outer: Scope, inner: Scope): boolean {
  if (outer.kind === "all") return true;
  return JSON.stringify(outer) === JSON.stringify(inner);
}

const MAX_DELEGATION_DEPTH = 3;

function grantIsValid(g: Grant, now: Date, ctx: PolicyContext, depth = 0): boolean {
  if (!isLive(g, now)) return false;
  if (g.delegatedFrom === undefined) return true;
  if (depth >= MAX_DELEGATION_DEPTH || !ctx.resolveActor) return false;
  const grantor = ctx.resolveActor(g.delegatedFrom);
  if (!grantor || grantor.disabled) return false;
  // Derived grants die the moment the grantor no longer holds covering authority.
  return grantor.grants.some(
    (pg) =>
      permissionCovers(pg.permission, g.permission) &&
      scopeCovers(pg.scope, g.scope) &&
      grantIsValid(pg, now, ctx, depth + 1),
  );
}

/** The one authorization decision. Deny by default. */
export function can(actor: Actor, permission: Permission, res: ResourceRef, ctx: PolicyContext = {}): boolean {
  if (actor.disabled) return false;
  if (OWNER_ONLY.has(permission)) return actor.isOwner; // not grantable, not delegable
  const now = ctx.now ?? new Date();
  return actor.grants.some(
    (g) =>
      permissionCovers(g.permission, permission) &&
      grantIsValid(g, now, ctx) &&
      scopeMatches(g.scope, actor, res),
  );
}

export class DelegationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DelegationError";
  }
}

export type DelegationRequest = Readonly<{
  delegateeId: string;
  permissions: readonly Permission[];
  scope: Scope;
  expiresAt: Date; // delegations must be time-boxed
}>;

/** Create delegated grants: permissions ⊆ grantor's, scope ⊆ grantor's, expiry ≤ grantor's grant. */
export function delegate(grantor: Actor, req: DelegationRequest, ctx: PolicyContext = {}): Grant[] {
  const now = ctx.now ?? new Date();
  if (grantor.disabled) throw new DelegationError("Grantor is disabled");
  if (req.expiresAt.getTime() <= now.getTime()) throw new DelegationError("Delegation must expire in the future");
  return req.permissions.map((p) => {
    if (OWNER_ONLY.has(p)) throw new DelegationError(`${p} is owner-only and cannot be delegated`);
    const source = grantor.grants.find(
      (g) =>
        permissionCovers(g.permission, p) &&
        grantIsValid(g, now, ctx) &&
        scopeCovers(g.scope, req.scope) &&
        (g.expiresAt === undefined || g.expiresAt.getTime() >= req.expiresAt.getTime()),
    );
    if (!source) throw new DelegationError(`Delegation of ${p} exceeds grantor's authority`);
    return { permission: p, scope: req.scope, expiresAt: req.expiresAt, delegatedFrom: grantor.id };
  });
}
