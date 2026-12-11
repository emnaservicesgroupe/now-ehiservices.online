import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { can, type Actor, type Grant, type ResourceRef, type Scope } from "@globe-bridge/permissions";
import { migrate, MigrationError } from "./migrate";
import { withActor } from "./session";
import { mkdtemp, writeFile, copyFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MIGRATIONS_DIR } from "./migrate";

/**
 * Integration tests against a REAL PostgreSQL (docs/08 §1). Set TEST_DATABASE_URL to a superuser
 * connection on a database whose name starts with "gb_test" — the suite drops and recreates schemas.
 * In CI the variable is mandatory; locally the suite is skipped (loudly) when it is absent.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) {
  throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");
}
if (!adminUrl) console.warn("⚠ database tests SKIPPED: TEST_DATABASE_URL not set");

const APP_LOGIN = "test-only-app-login";
const id = () => randomUUID();

describe.skipIf(!adminUrl)("Postgres RLS & foundation (docs/04, docs/03)", () => {
  let admin: Client;
  let app: Pool;

  const E1 = id();
  const D1 = id(), D2 = id();
  const owner = id(), A = id(), B = id(), mgr = id(), deleg = id(), outsider = id(), disabled = id(), expired = id(), revoked = id(), sharedUser = id();
  const c = { c1: id(), c2: id(), c3: id(), c4: id(), c5: id() };
  const future = new Date(Date.now() + 86_400_000 * 30);
  const past = new Date(Date.now() - 86_400_000);

  const grant = (user: string, permission: string, kind: string, ref: string | null = null, extra: Partial<{ expires: Date; revoked: boolean; from: string }> = {}) =>
    admin.query(
      `INSERT INTO scope_grants (user_id, permission, scope_kind, scope_ref, expires_at, revoked_at, delegated_from)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [user, permission, kind, ref, extra.expires ?? null, extra.revoked ? new Date() : null, extra.from ?? null],
    );

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query("DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS gb CASCADE; CREATE SCHEMA public;");
    await migrate(admin);

    await admin.query(`ALTER ROLE gb_app LOGIN PASSWORD '${APP_LOGIN}'`);
    const u = new URL(adminUrl!);
    u.username = "gb_app";
    u.password = APP_LOGIN;
    app = new Pool({ connectionString: u.toString(), max: 4 });

    await admin.query("INSERT INTO legal_entities (id, name) VALUES ($1, 'Test Entity')", [E1]);
    await admin.query("INSERT INTO departments (id, legal_entity_id, key, name) VALUES ($1,$3,'inside','Inside'), ($2,$3,'outside','Outside')", [D1, D2, E1]);
    const users: [string, string, boolean, string][] = [
      [owner, "owner", true, "active"], [A, "a", false, "active"], [B, "b", false, "active"], [mgr, "mgr", false, "active"],
      [deleg, "deleg", false, "active"], [outsider, "outsider", false, "active"], [disabled, "disabled", false, "disabled"],
      [expired, "expired", false, "active"], [revoked, "revoked", false, "active"], [sharedUser, "shared", false, "active"],
    ];
    for (const [uid, name, isOwner, status] of users) {
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, status, mfa_required) VALUES ($1,$2,$3,$4,$5,false)", [uid, `${name}@test.invalid`, name, isOwner, status]);
    }
    // candidates: (id, file, dept, creator, owner, assignee)
    const cands: [string, string, string, string, string | null, string | null][] = [
      [c.c1, "GB-1", D1, A, null, A],      // A's own
      [c.c2, "GB-2", D1, B, null, B],      // B's own, same dept
      [c.c3, "GB-3", D2, A, null, null],   // other dept, created by A, unassigned
      [c.c4, "GB-4", D2, B, null, B],      // B's, shared with sharedUser
      [c.c5, "GB-5", D1, B, A, B],         // B-created, owner_user = A
    ];
    for (const [cid, file, dept, creator, ownerUser, assignee] of cands) {
      await admin.query(
        `INSERT INTO candidates (id, legal_entity_id, file_no, given_names, family_name, department_id, creator_user_id, owner_user_id, assignee_user_id)
         VALUES ($1,$2,$3,'Test','Person',$4,$5,$6,$7)`, [cid, E1, file, dept, creator, ownerUser, assignee]);
    }
    await admin.query("INSERT INTO record_shares (resource_type, resource_id, user_id, granted_by) VALUES ('candidate',$1,$2,$3)", [c.c4, sharedUser, owner]);

    await grant(owner, "*:*", "all");
    for (const p of ["candidate:view", "candidate:update", "candidate:create"]) await grant(A, p, "assigned");
    await grant(A, "candidate:view", "created");
    await grant(A, "candidate:create", "created");
    await grant(B, "candidate:view", "assigned");
    await grant(B, "candidate:create", "created");
    await grant(mgr, "candidate:view", "department", D1, { expires: future });
    await grant(deleg, "candidate:view", "department", D1, { expires: future, from: mgr });
    await grant(disabled, "candidate:view", "all");
    await grant(expired, "candidate:view", "all", null, { expires: past });
    await grant(revoked, "candidate:view", "all", null, { revoked: true });
    await grant(sharedUser, "candidate:view", "shared");
  });

  afterAll(async () => {
    await app?.end();
    await admin?.end();
  });

  const visible = (actor: string | null) =>
    withActor(app, actor, async (db) => (await db.query<{ file_no: string }>("SELECT file_no FROM candidates ORDER BY file_no")).rows.map((r) => r.file_no));

  describe("role hygiene (docs/03 §1)", () => {
    it("application role is not superuser, not BYPASSRLS, not owner; RLS is forced", async () => {
      const r = await admin.query(`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname='gb_app'`);
      expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
      const t = await admin.query(`SELECT relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relname='candidates'`);
      expect(t.rows[0].relrowsecurity).toBe(true);
      expect(t.rows[0].relforcerowsecurity).toBe(true);
      expect(t.rows[0].owner).not.toBe("gb_app");
    });
    it("app role cannot read identity/grant tables directly", async () => {
      await expect(withActor(app, A, (db) => db.query("SELECT * FROM scope_grants"))).rejects.toThrow(/permission denied/);
      await expect(withActor(app, A, (db) => db.query("SELECT * FROM users"))).rejects.toThrow(/permission denied/);
    });
  });

  describe("T-RBAC-01 staff isolation at the database layer", () => {
    it("A sees own + created + owner-assigned rows only; B sees only B's assigned", async () => {
      expect(await visible(A)).toEqual(["GB-1", "GB-3", "GB-5"]);
      expect(await visible(B)).toEqual(["GB-2", "GB-4", "GB-5"]);
    });
    it("count(*) and direct-id lookups respect scope (no side channel)", async () => {
      const n = await withActor(app, A, async (db) => (await db.query("SELECT count(*)::int AS n FROM candidates")).rows[0].n);
      expect(n).toBe(3);
      const direct = await withActor(app, A, (db) => db.query("SELECT 1 FROM candidates WHERE id=$1", [c.c2]));
      expect(direct.rowCount).toBe(0);
    });
    it("no actor ⇒ nothing (fail closed); unknown actor ⇒ nothing", async () => {
      expect(await visible(null)).toEqual([]);
      expect(await visible(id())).toEqual([]);
    });
    it("a user with no grants sees nothing", async () => {
      expect(await visible(outsider)).toEqual([]);
    });
    it("disabled, expired and revoked grants give nothing", async () => {
      expect(await visible(disabled)).toEqual([]);
      expect(await visible(expired)).toEqual([]);
      expect(await visible(revoked)).toEqual([]);
    });
    it("shared workspace shows only explicitly shared records", async () => {
      expect(await visible(sharedUser)).toEqual(["GB-4"]);
    });
    it("owner with *:* sees everything", async () => {
      expect(await visible(owner)).toEqual(["GB-1", "GB-2", "GB-3", "GB-4", "GB-5"]);
    });
    it("cannot update another staff member's record (0 rows); can update own", async () => {
      const other = await withActor(app, A, (db) => db.query("UPDATE candidates SET family_name='X' WHERE id=$1", [c.c2]));
      expect(other.rowCount).toBe(0);
      const own = await withActor(app, A, (db) => db.query("UPDATE candidates SET family_name='Y' WHERE id=$1 RETURNING version", [c.c1]));
      expect(own.rowCount).toBe(1);
      expect(own.rows[0].version).toBe(2); // optimistic-lock version bumped by trigger
    });
    it("cannot move a record out of own scope via UPDATE (attribution guard since 0014, WITH CHECK behind it)", async () => {
      await expect(withActor(app, A, (db) => db.query("UPDATE candidates SET assignee_user_id=$2, creator_user_id=$2 WHERE id=$1", [c.c1, B])))
        .rejects.toThrow(/never change/);
      await expect(withActor(app, A, (db) => db.query("UPDATE candidates SET assignee_user_id=$2 WHERE id=$1", [c.c1, B])))
        .rejects.toThrow(/reassign_candidate/);
    });
    it("insert: creator must be the actor and scope must allow it", async () => {
      const ins = (actor: string, creator: string, file: string) => withActor(app, actor, (db) =>
        db.query(`INSERT INTO candidates (legal_entity_id, file_no, given_names, family_name, creator_user_id) VALUES ($1,$2,'N','F',$3)`, [E1, file, creator]));
      await expect(ins(A, A, "GB-100")).resolves.toBeTruthy();
      await expect(ins(A, B, "GB-101")).rejects.toThrow(/row-level security/); // forging creator
      await expect(ins(outsider, outsider, "GB-102")).rejects.toThrow(/row-level security/); // no permission
    });
    it("DELETE is never possible for the app role", async () => {
      await expect(withActor(app, owner, (db) => db.query("DELETE FROM candidates WHERE id=$1", [c.c1]))).rejects.toThrow(/permission denied/);
    });
    it("file number is unique per legal entity", async () => {
      await expect(admin.query(
        `INSERT INTO candidates (legal_entity_id, file_no, given_names, family_name, creator_user_id) VALUES ($1,'GB-1','D','D',$2)`, [E1, A]))
        .rejects.toThrow(/duplicate key/);
    });
  });

  describe("T-RBAC-05 delegation is live-validated in SQL", () => {
    it("delegatee sees the department while the grantor holds authority", async () => {
      expect(await visible(deleg)).toEqual(["GB-1", "GB-2", "GB-5"]);
    });
    it("…and loses it the moment the grantor's grant is revoked or the grantor is disabled", async () => {
      await admin.query("UPDATE scope_grants SET revoked_at = now() WHERE user_id=$1", [mgr]);
      expect(await visible(deleg)).toEqual([]);
      await admin.query("UPDATE scope_grants SET revoked_at = NULL WHERE user_id=$1", [mgr]);
      expect(await visible(deleg)).toEqual(["GB-1", "GB-2", "GB-5"]);
      await admin.query("UPDATE users SET status='disabled' WHERE id=$1", [mgr]);
      expect(await visible(deleg)).toEqual([]);
      await admin.query("UPDATE users SET status='active' WHERE id=$1", [mgr]);
    });
    it("delegated grants must be time-boxed (constraint)", async () => {
      await expect(grant(deleg, "candidate:view", "department", D2, { from: mgr })).rejects.toThrow(/check constraint/);
    });
  });

  describe("owner-only permissions (BR-21/22) are not grantable", () => {
    it("has_scope('reservation:approve') is true only for an active owner", async () => {
      await grant(A, "reservation:approve", "all"); // even a (mistaken) grant gives nothing
      const q = (actor: string) => withActor(app, actor, async (db) =>
        (await db.query("SELECT gb.has_scope('reservation:approve', NULL, NULL, NULL, NULL, NULL, NULL, 'reservation') AS ok")).rows[0].ok);
      expect(await q(owner)).toBe(true);
      expect(await q(A)).toBe(false);
      expect(await q(disabled)).toBe(false);
    });
  });

  describe("audit log is append-only (AUD-01)", () => {
    it("app can insert; nobody — not even the owner role — can update, delete or truncate", async () => {
      await withActor(app, A, (db) => db.query("INSERT INTO audit_events (actor_id, action) VALUES ($1,'test.action')", [A]));
      await expect(admin.query("UPDATE audit_events SET action='x'")).rejects.toThrow(/append-only/);
      await expect(admin.query("DELETE FROM audit_events")).rejects.toThrow(/append-only/);
      await expect(admin.query("TRUNCATE audit_events")).rejects.toThrow(/append-only/);
      await expect(withActor(app, A, (db) => db.query("SELECT * FROM audit_events"))).rejects.toThrow(/permission denied/);
    });
  });

  describe("idempotency keys", () => {
    it("same (actor, route, key) cannot be inserted twice", async () => {
      const ins = () => withActor(app, A, (db) =>
        db.query("INSERT INTO idempotency_keys (actor_id, route, key, request_hash) VALUES ($1,'POST /candidates','k1','h')", [A]));
      await ins();
      await expect(ins()).rejects.toThrow(/duplicate key/);
    });
  });

  describe("parity: SQL policy ≡ TypeScript policy engine (packages/permissions)", () => {
    it("candidate:view decisions agree for every user × candidate", async () => {
      const users = (await admin.query("SELECT id, is_owner, status FROM users")).rows;
      const grants = (await admin.query("SELECT user_id, permission, scope_kind, scope_ref, expires_at, revoked_at, delegated_from FROM scope_grants")).rows;
      const cands = (await admin.query("SELECT id, legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id FROM candidates")).rows;
      const shares = (await admin.query("SELECT resource_id, user_id FROM record_shares WHERE resource_type='candidate'")).rows;

      const toScope = (kind: string, ref: string | null): Scope => {
        switch (kind) {
          case "all": return { kind: "all" };
          case "entity": return { kind: "entity", entityId: ref! };
          case "department": return { kind: "department", departmentId: ref! };
          case "assigned": return { kind: "assigned" };
          case "created": return { kind: "created" };
          case "shared": return { kind: "shared" };
          case "agency": return { kind: "agency", agencyId: ref! };
          default: return { kind: "record", resourceId: ref! };
        }
      };
      const actors = new Map<string, Actor>(users.map((u) => [u.id, {
        id: u.id, isOwner: u.is_owner, disabled: u.status !== "active",
        grants: grants.filter((g) => g.user_id === u.id).map((g): Grant => ({
          permission: g.permission, scope: toScope(g.scope_kind, g.scope_ref),
          ...(g.expires_at ? { expiresAt: new Date(g.expires_at) } : {}),
          ...(g.revoked_at ? { revoked: true } : {}),
          ...(g.delegated_from ? { delegatedFrom: g.delegated_from } : {}),
        })),
      }]));
      const ctx = { now: new Date(), resolveActor: (uid: string) => actors.get(uid) };

      let compared = 0;
      for (const u of users) {
        const dbVisible = new Set((await withActor(app, u.id, (db) => db.query<{ id: string }>("SELECT id FROM candidates"))).rows.map((r) => r.id));
        for (const row of cands) {
          const res: ResourceRef = {
            type: "candidate", id: row.id, entityId: row.legal_entity_id, departmentId: row.department_id,
            assigneeId: row.assignee_user_id ?? undefined, ownerId: row.owner_user_id ?? undefined, creatorId: row.creator_user_id,
            sharedWith: shares.filter((s) => s.resource_id === row.id).map((s) => s.user_id),
          } as ResourceRef;
          expect(can(actors.get(u.id)!, "candidate:view", res, ctx), `user ${u.id} × ${row.id}`).toBe(dbVisible.has(row.id));
          compared++;
        }
      }
      expect(compared).toBeGreaterThan(40);
    });
  });
});

describe.skipIf(!adminUrl)("migration runner", () => {
  it("is idempotent, and refuses a modified applied migration", async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      const again = await migrate(admin);
      expect(again.applied).toEqual([]);
      expect(again.skipped).toContain("0001_foundation.sql");

      const dir = await mkdtemp(path.join(tmpdir(), "gb-mig-"));
      for (const f of await readdir(MIGRATIONS_DIR)) await copyFile(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
      await writeFile(path.join(dir, "0001_foundation.sql"), "-- tampered\n");
      await expect(migrate(admin, dir)).rejects.toThrow(MigrationError);
    } finally {
      await admin.end();
    }
  });
});
