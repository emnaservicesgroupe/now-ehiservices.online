import { describe, expect, it } from "vitest";
import {
  agencyAccess, can, delegate, DelegationError, DOCUMENT_PERMISSIONS, DOCUMENT_ROLES, documentGrantsForRole, FIELD_ACCESS, isDescendant, project, wouldCreateCycle,
  type Actor, type ResourceRef,
} from "./index";

const now = new Date("2026-12-09T12:00:00Z");
const ctxNow = { now };
const future = new Date("2027-01-01T00:00:00Z");

const owner: Actor = { id: "owner", isOwner: true, grants: [{ permission: "*:*", scope: { kind: "all" } }] };
const staffA: Actor = {
  id: "A", isOwner: false,
  grants: [
    { permission: "candidate:view", scope: { kind: "assigned" } },
    { permission: "candidate:update", scope: { kind: "assigned" } },
    { permission: "candidate:view", scope: { kind: "created" } },
    { permission: "candidate:view", scope: { kind: "shared" } },
  ],
};
const staffB: Actor = { id: "B", isOwner: false, grants: [{ permission: "candidate:view", scope: { kind: "assigned" } }] };
const cand = (over: Partial<ResourceRef> = {}): ResourceRef => ({ type: "candidate", id: "c1", assigneeId: "A", creatorId: "A", ...over });

describe("T-RBAC-01 own view / isolation (deny by default)", () => {
  it("assignee sees own; other staff does not", () => {
    expect(can(staffA, "candidate:view", cand(), ctxNow)).toBe(true);
    expect(can(staffB, "candidate:view", cand(), ctxNow)).toBe(false);
  });
  it("has no permission → denied even for own record", () => {
    expect(can(staffB, "candidate:update", cand({ assigneeId: "B" }), ctxNow)).toBe(false);
  });
  it("shared workspace is explicit and auditable (only when shared)", () => {
    expect(can(staffA, "candidate:view", cand({ assigneeId: "Z", creatorId: "Z" }), ctxNow)).toBe(false);
    expect(can(staffA, "candidate:view", cand({ assigneeId: "Z", creatorId: "Z", sharedWith: ["A"] }), ctxNow)).toBe(true);
  });
  it("disabled actors and revoked/expired grants are denied", () => {
    expect(can({ ...staffA, disabled: true }, "candidate:view", cand(), ctxNow)).toBe(false);
    const expired: Actor = { ...staffA, grants: [{ permission: "candidate:view", scope: { kind: "all" }, expiresAt: new Date("2026-01-01") }] };
    expect(can(expired, "candidate:view", cand(), ctxNow)).toBe(false);
    const revoked: Actor = { ...staffA, grants: [{ permission: "candidate:view", scope: { kind: "all" }, revoked: true }] };
    expect(can(revoked, "candidate:view", cand(), ctxNow)).toBe(false);
  });
});

describe("T-RBAC-06 owner-only actions (BR-21/22)", () => {
  const adminWithEverything: Actor = { id: "admin", isOwner: false, grants: [{ permission: "*:*", scope: { kind: "all" } }, { permission: "reservation:approve", scope: { kind: "all" } }] };
  it("only the owner can approve a reservation or disclosure — even an admin holding the grant", () => {
    const r: ResourceRef = { type: "reservation", id: "r1" };
    expect(can(owner, "reservation:approve", r, ctxNow)).toBe(true);
    expect(can(adminWithEverything, "reservation:approve", r, ctxNow)).toBe(false);
    expect(can(adminWithEverything, "disclosure:approve", r, ctxNow)).toBe(false);
  });
  it("wildcards work for ordinary permissions but never reach owner-only ones", () => {
    const c: ResourceRef = { type: "candidate", id: "c1" };
    expect(can(owner, "candidate:view", c, ctxNow)).toBe(true);
    expect(can(adminWithEverything, "candidate:view", c, ctxNow)).toBe(true);
    const resourceWildcard: Actor = { id: "w", isOwner: false, grants: [{ permission: "candidate:*", scope: { kind: "all" } }] };
    expect(can(resourceWildcard, "candidate:export", c, ctxNow)).toBe(true);
    expect(can(resourceWildcard, "payment:register", c, ctxNow)).toBe(false);
    expect(can(resourceWildcard, "reservation:approve", c, ctxNow)).toBe(false);
  });
  it("cannot be delegated", () => {
    expect(() => delegate(owner, { delegateeId: "admin", permissions: ["reservation:approve"], scope: { kind: "all" }, expiresAt: future }, ctxNow))
      .toThrow(DelegationError);
  });
});

describe("T-RBAC-05 delegation ⊆ delegator, re-checked at use", () => {
  const manager: Actor = {
    id: "mgr", isOwner: false,
    grants: [{ permission: "candidate:view", scope: { kind: "department", departmentId: "d1" }, expiresAt: future }],
  };
  it("rejects permissions the grantor does not hold", () => {
    expect(() => delegate(manager, { delegateeId: "x", permissions: ["payment:register"], scope: { kind: "department", departmentId: "d1" }, expiresAt: future }, ctxNow))
      .toThrow(/exceeds grantor/);
  });
  it("rejects wider scope than the grantor's", () => {
    expect(() => delegate(manager, { delegateeId: "x", permissions: ["candidate:view"], scope: { kind: "all" }, expiresAt: future }, ctxNow))
      .toThrow(/exceeds grantor/);
    expect(() => delegate(manager, { delegateeId: "x", permissions: ["candidate:view"], scope: { kind: "department", departmentId: "d2" }, expiresAt: future }, ctxNow))
      .toThrow(/exceeds grantor/);
  });
  it("rejects expiry beyond the grantor's own grant and past expiry", () => {
    expect(() => delegate(manager, { delegateeId: "x", permissions: ["candidate:view"], scope: { kind: "department", departmentId: "d1" }, expiresAt: new Date("2028-01-01") }, ctxNow)).toThrow(DelegationError);
    expect(() => delegate(manager, { delegateeId: "x", permissions: ["candidate:view"], scope: { kind: "department", departmentId: "d1" }, expiresAt: new Date("2026-01-01") }, ctxNow)).toThrow(DelegationError);
  });
  it("valid delegation works, and dies as soon as the grantor loses authority", () => {
    const grants = delegate(manager, { delegateeId: "x", permissions: ["candidate:view"], scope: { kind: "department", departmentId: "d1" }, expiresAt: future }, ctxNow);
    const delegatee: Actor = { id: "x", isOwner: false, grants };
    const res: ResourceRef = { type: "candidate", id: "c9", departmentId: "d1" };
    const directory = new Map<string, Actor>([["mgr", manager]]);
    const ctx = { now, resolveActor: (id: string) => directory.get(id) };
    expect(can(delegatee, "candidate:view", res, ctx)).toBe(true);
    // revoke the manager's authority → derived grant stops at the next request
    directory.set("mgr", { ...manager, grants: [] });
    expect(can(delegatee, "candidate:view", res, ctx)).toBe(false);
    // disabled grantor also kills it
    directory.set("mgr", { ...manager, disabled: true });
    expect(can(delegatee, "candidate:view", res, ctx)).toBe(false);
  });
  it("delegated grants without a resolvable grantor are denied (fail closed)", () => {
    const grants = delegate(manager, { delegateeId: "x", permissions: ["candidate:view"], scope: { kind: "department", departmentId: "d1" }, expiresAt: future }, ctxNow);
    expect(can({ id: "x", isOwner: false, grants }, "candidate:view", { type: "candidate", id: "c", departmentId: "d1" }, ctxNow)).toBe(false);
  });
});

describe("T-RBAC-03 agency hierarchy", () => {
  //  root ─ a ─ a1
  //      └─ b ─ b1
  const parentOf = new Map<string, string | null>([["root", null], ["a", "root"], ["b", "root"], ["a1", "a"], ["b1", "b"]]);

  it("parent has NO implicit access to children; siblings and others none", () => {
    expect(agencyAccess("a", "a1", parentOf, [])).toBe("none");
    expect(agencyAccess("a", "b", parentOf, [])).toBe("none");
    expect(agencyAccess("a1", "a", parentOf, [])).toBe("none"); // child cannot see parent
    expect(agencyAccess("a", "a", parentOf, [])).toBe("manage");
  });
  it("explicit grant opens only what it names; revocation closes it", () => {
    const g = [{ parent: "a", child: "a1", access: "read" as const, includeDescendants: false }];
    expect(agencyAccess("a", "a1", parentOf, g)).toBe("read");
    expect(agencyAccess("a", "b1", parentOf, g)).toBe("none");
    expect(agencyAccess("a", "a1", parentOf, [{ ...g[0]!, revoked: true }])).toBe("none");
  });
  it("includeDescendants extends to the subtree only", () => {
    const g = [{ parent: "root", child: "a", access: "read" as const, includeDescendants: true }];
    expect(agencyAccess("root", "a1", parentOf, g)).toBe("read");
    expect(agencyAccess("root", "b1", parentOf, g)).toBe("none");
  });
  it("rejects cycles and self-parenting; allows valid moves", () => {
    expect(wouldCreateCycle(parentOf, "a", "a1")).toBe(true); // a under its own child
    expect(wouldCreateCycle(parentOf, "a", "a")).toBe(true);
    expect(wouldCreateCycle(parentOf, "a1", "b")).toBe(false);
    expect(isDescendant(parentOf, "root", "b1")).toBe(true);
  });
  it("refuses to extend an already-cyclic structure", () => {
    const bad = new Map<string, string | null>([["x", "y"], ["y", "x"], ["z", null]]);
    expect(wouldCreateCycle(bad, "z", "x")).toBe(true);
  });
});

describe("T-RBAC-04 field masks: denied fields are absent, not null", () => {
  const record = { ref: "Candidate 024", profession: "Welder", fullName: "Test Person", phone: "+355000", passportNo: "P123", agencyPrice: 2500, supplierCost: 1500, margin: 1000, notes: "internal", unclassified: "x" };
  const classes = {
    ref: "opaque", profession: "opaque", fullName: "identity", phone: "contact", passportNo: "identity",
    agencyPrice: "financial_sale", supplierCost: "financial_cost", margin: "margin", notes: "internal_note",
  } as const;

  it("employer sees only opaque fields — no name/contact/price/cost/margin keys at all", () => {
    const out = project(record, classes, FIELD_ACCESS.employer);
    expect(Object.keys(out).sort()).toEqual(["profession", "ref"]);
    for (const k of ["fullName", "phone", "passportNo", "agencyPrice", "supplierCost", "margin", "notes"]) expect(k in out).toBe(false);
  });
  it("agency never sees candidate contact, cost or margin", () => {
    const out = project(record, classes, FIELD_ACCESS.agency);
    expect("supplierCost" in out || "margin" in out || "phone" in out || "passportNo" in out).toBe(false);
    expect(out.agencyPrice).toBe(2500);
  });
  it("unclassified fields are denied even for the owner (deny-by-default)", () => {
    expect("unclassified" in project(record, classes, FIELD_ACCESS.owner)).toBe(false);
  });
  it("staff without identity permission cannot see passport/name; staff_identity can", () => {
    expect("passportNo" in project(record, classes, FIELD_ACCESS.staff)).toBe(false);
    expect(project(record, classes, FIELD_ACCESS.staff_identity).passportNo).toBe("P123");
  });
});

describe("document permissions by role (decision D-42)", () => {
  const ent = "entity-1", dept = "dept-1";
  const actor = (role: (typeof DOCUMENT_ROLES)[number], id = "U") => ({ id, isOwner: false, grants: documentGrantsForRole(role, { entityId: ent, departmentId: dept }) });
  const file = (over: Partial<ResourceRef> = {}): ResourceRef => ({ type: "candidate", id: "c1", entityId: ent, departmentId: dept, assigneeId: "someone", creatorId: "someone", ...over });
  const can3 = (a: ReturnType<typeof actor>, r: ResourceRef) => DOCUMENT_PERMISSIONS.map((p) => can(a, p, r, {}));

  it("grants only the three document permissions, and only to the roles decided", () => {
    for (const role of DOCUMENT_ROLES) for (const g of documentGrantsForRole(role, { entityId: ent, departmentId: dept })) expect(DOCUMENT_PERMISSIONS).toContain(g.permission as never);
    for (const none of ["accountant", "finance_manager", "auditor"] as const) expect(documentGrantsForRole(none)).toEqual([]);
  });
  it("administrators and managers see, add and review within their entity / department only", () => {
    expect(can3(actor("administrator"), file())).toEqual([true, true, true]);
    expect(can3(actor("administrator"), file({ entityId: "other" }))).toEqual([false, false, false]);
    for (const r of ["department_manager", "recruitment_manager"] as const) {
      expect(can3(actor(r), file())).toEqual([true, true, true]);
      expect(can3(actor(r), file({ departmentId: "other" }))).toEqual([false, false, false]);
    }
  });
  it("a recruiter sees and adds documents of their own candidates, never reviews, never sees others'", () => {
    expect(can3(actor("recruiter", "U"), file({ creatorId: "U" }))).toEqual([true, true, false]);
    expect(can3(actor("recruiter", "U"), file({ assigneeId: "U" }))).toEqual([true, true, false]);
    expect(can3(actor("recruiter", "U"), file())).toEqual([false, false, false]);
  });
  it("a visa officer works on assigned files and may review; the Inside-Albania officer may not review", () => {
    expect(can3(actor("visa_officer", "U"), file({ assigneeId: "U" }))).toEqual([true, true, true]);
    expect(can3(actor("visa_officer", "U"), file())).toEqual([false, false, false]);
    expect(can3(actor("inside_albania_officer", "U"), file({ assigneeId: "U" }))).toEqual([true, true, false]);
  });
  it("accounting and auditors get no document access by default", () => {
    for (const r of ["accountant", "finance_manager", "auditor"] as const) expect(can3(actor(r, "U"), file({ creatorId: "U", assigneeId: "U" }))).toEqual([false, false, false]);
  });
  it("roles that need a place to apply to refuse to be created without it", () => {
    expect(() => documentGrantsForRole("administrator")).toThrow();
    expect(() => documentGrantsForRole("department_manager")).toThrow();
  });
});
