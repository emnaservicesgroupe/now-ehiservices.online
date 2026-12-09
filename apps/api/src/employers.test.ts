import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Employers + contacts on a real PostgreSQL, through the HTTP API, as the non-owner app role (RLS applies).
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_employers";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: employers and contacts", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  const ids = { alice: randomUUID(), bob: randomUUID(), viewer: randomUUID(), none: randomUUID() };
  const tokens: Record<keyof typeof ids, string> = { alice: "", bob: "", viewer: "", none: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: keyof typeof ids, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const create = (who: keyof typeof ids, body: object, key: string = randomUUID()) =>
    app.inject({ method: "POST", url: "/api/v1/employers", headers: h(who, { "idempotency-key": key }), payload: body });
  const emp = (over: object = {}) => ({ legalEntityId: E1, name: `Acme ${randomUUID().slice(0, 6)}`, country: "de", ...over });
  const get = (who: keyof typeof ids, url: string) => app.inject({ url, headers: h(who) });
  const patch = (who: keyof typeof ids, url: string, payload: object) => app.inject({ method: "PATCH", url, headers: h(who), payload });
  const addContact = (who: keyof typeof ids, employerId: string, body: object, key: string = randomUUID()) =>
    app.inject({ method: "POST", url: `/api/v1/employers/${employerId}/contacts`, headers: h(who, { "idempotency-key": key }), payload: body });

  beforeAll(async () => {
    const root = new Client({ connectionString: adminUrl });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await root.query(`CREATE DATABASE ${DB}`);
    await root.end();
    admin = new Client({ connectionString: withDb(adminUrl!, DB) });
    await admin.connect();
    await migrate(admin);
    await admin.query("ALTER ROLE gb_app LOGIN PASSWORD 'test-only-app-login'");
    await admin.query("ALTER ROLE gb_auth LOGIN PASSWORD 'test-only-auth-login'");
    await admin.query("INSERT INTO legal_entities (id, name) VALUES ($1, 'Test Entity')", [E1]);
    const hash = await hashPassword(PW);
    for (const [k, id] of Object.entries(ids)) {
      await admin.query("INSERT INTO users (id, email, display_name) VALUES ($1,$2,$3)", [id, `${k}@emp.test`, k]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    // alice & bob: manage what they created. viewer: may see every employer, change none. none: no employer rights.
    for (const u of [ids.alice, ids.bob]) {
      for (const p of ["employer:view", "employer:create", "employer:update"]) {
        await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'created')", [u, p]);
      }
    }
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'employer:view','all')", [ids.viewer]);
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'candidate:view','created')", [ids.none]);

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Array<keyof typeof ids>) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@emp.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  it("requires authentication", async () => {
    expect((await app.inject({ url: "/api/v1/employers" })).statusCode).toBe(401);
  });

  it("creates an employer (country normalised, empty optionals stored as null), owned by the creator, audited", async () => {
    const r = await create("alice", emp({ name: "  Müller Bau GmbH ", city: "Berlin", website: "", industry: "Construction" }));
    expect(r.statusCode).toBe(201);
    const e = j(r);
    expect(e).toMatchObject({ name: "Müller Bau GmbH", country: "DE", city: "Berlin", website: null, status: "prospect", creatorUserId: ids.alice, ownerUserId: ids.alice, version: 1 });
    const a = await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE action='employer.created' AND subject_id=$1 AND actor_id=$2", [e.id, ids.alice]);
    expect(a.rows[0].n).toBe(1);
  });

  it("is idempotent: the same key replays the first result instead of creating twice; a different body with that key is refused", async () => {
    const key = randomUUID();
    const body = emp();
    const [a, b] = await Promise.all([create("alice", body, key), create("alice", body, key)]);
    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes[0]).toBe(201);
    expect([201, 409]).toContain(codes[1]); // the loser either replays (201) or sees "in progress" (409)
    const again = await create("alice", body, key);
    expect(again.statusCode).toBe(201);
    expect(again.headers["idempotency-replayed"]).toBe("true");
    expect((await create("alice", { ...body, name: "Other Name" }, key)).statusCode).toBe(422);
    const n = await admin.query("SELECT count(*)::int AS n FROM employers WHERE name=$1", [body.name]);
    expect(n.rows[0].n).toBe(1);
    expect((await app.inject({ method: "POST", url: "/api/v1/employers", headers: h("alice"), payload: emp() })).statusCode).toBe(422); // key required
  });

  it("refuses a duplicate company (same name, any case/spacing, same country) but allows the same name in another country", async () => {
    expect((await create("alice", emp({ name: "Nordic Fish AS", country: "NO" }))).statusCode).toBe(201);
    const dup = await create("bob", emp({ name: "  nordic fish as ", country: "no" }));
    expect(dup.statusCode).toBe(409);
    expect(j(dup).error.code).toBe("conflict.duplicate");
    expect((await create("alice", emp({ name: "Nordic Fish AS", country: "SE" }))).statusCode).toBe(201);
  });

  it("validates input and never echoes submitted values", async () => {
    const r = await create("alice", emp({ country: "Germany", website: "javascript:alert(1)", name: "X", extra: 1 }));
    expect(r.statusCode).toBe(422);
    const paths = j(r).error.issues.map((i: { path: string }) => i.path);
    expect(paths).toEqual(expect.arrayContaining(["country", "website", "name"]));
    expect(r.body).not.toContain("javascript:alert");
  });

  it("staff isolation: bob cannot see, count, open or edit alice's employers (404, not 403); viewer sees all but edits none", async () => {
    const mine = j(await create("alice", emp({ name: "Alice Only Ltd" })));
    const bobList = j(await get("bob", "/api/v1/employers?limit=100"));
    expect(bobList.items.map((e: { id: string }) => e.id)).not.toContain(mine.id);
    const bobCount = (await admin.query("SELECT count(*)::int AS n FROM employers WHERE creator_user_id=$1 AND archived_at IS NULL", [ids.bob])).rows[0].n;
    expect(bobList.total).toBe(bobCount);
    expect((await get("bob", `/api/v1/employers/${mine.id}`)).statusCode).toBe(404);
    expect((await patch("bob", `/api/v1/employers/${mine.id}`, { version: 1, name: "Hijacked" })).statusCode).toBe(404);

    expect((await get("viewer", `/api/v1/employers/${mine.id}`)).statusCode).toBe(200);
    const vp = await patch("viewer", `/api/v1/employers/${mine.id}`, { version: 1, name: "Viewer edit" });
    expect(vp.statusCode).toBe(403);
    expect((await create("viewer", emp())).statusCode).toBe(403);

    expect(j(await get("none", "/api/v1/employers")).total).toBe(0);
    expect((await create("none", emp())).statusCode).toBe(403);
    expect((await admin.query("SELECT name FROM employers WHERE id=$1", [mine.id])).rows[0].name).toBe("Alice Only Ltd");
  });

  it("the app role cannot forge authorship, rewrite ownership, or delete", async () => {
    await expect(appPool.query("UPDATE employers SET creator_user_id = gen_random_uuid()")).rejects.toThrow(/permission denied/);
    await expect(appPool.query("UPDATE employers SET owner_user_id = gen_random_uuid()")).rejects.toThrow(/permission denied/);
    await expect(appPool.query("DELETE FROM employers")).rejects.toThrow(/permission denied/);
    await expect(appPool.query("UPDATE employer_contacts SET verified_at = now()")).rejects.toThrow(/permission denied/);
    await expect(appPool.query("UPDATE employer_contacts SET employer_id = gen_random_uuid()")).rejects.toThrow(/permission denied/);
    // Inserting as someone else is refused by RLS even with a valid actor set.
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.actor_id', $1, true)", [ids.alice]);
      await expect(db.query("INSERT INTO employers (legal_entity_id, name, country, creator_user_id) VALUES ($1,'Forged Co','FR',$2)", [E1, ids.bob]))
        .rejects.toThrow(/row-level security/);
    } finally { await db.query("ROLLBACK"); db.release(); }
  });

  it("optimistic locking: a stale version gets 409 with the current version; clearing optional fields works", async () => {
    const e = j(await create("alice", emp({ city: "Hamburg" })));
    const ok = await patch("alice", `/api/v1/employers/${e.id}`, { version: 1, status: "active", city: "" });
    expect(ok.statusCode).toBe(200);
    expect(j(ok)).toMatchObject({ status: "active", city: null, version: 2 });
    const stale = await patch("alice", `/api/v1/employers/${e.id}`, { version: 1, status: "inactive" });
    expect(stale.statusCode).toBe(409);
    expect(j(stale).error).toMatchObject({ code: "conflict.version", currentVersion: 2 });
    expect((await patch("alice", `/api/v1/employers/${e.id}`, { version: 2 })).statusCode).toBe(422); // nothing to update
  });

  it("archive hides the employer from lists, blocks edits, frees the name, and can be restored", async () => {
    const e = j(await create("alice", emp({ name: "Seasonal Farm", country: "IT" })));
    const arch = await patch("alice", `/api/v1/employers/${e.id}`, { version: 1, archived: true });
    expect(arch.statusCode).toBe(200);
    expect(j(arch).archivedAt).not.toBeNull();
    const list = j(await get("alice", "/api/v1/employers?q=Seasonal"));
    expect(list.items).toHaveLength(0);
    expect((await patch("alice", `/api/v1/employers/${e.id}`, { version: 2, name: "Edited" })).statusCode).toBe(403);
    expect((await create("alice", emp({ name: "Seasonal Farm", country: "IT" }))).statusCode).toBe(201); // name is free again
    const restoreBlocked = await patch("alice", `/api/v1/employers/${e.id}`, { version: 2, archived: false });
    expect(restoreBlocked.statusCode).toBe(409); // restoring would create a live duplicate
    const a = await admin.query("SELECT action FROM audit_events WHERE subject_id=$1 ORDER BY id", [e.id]);
    expect(a.rows.map((r) => r.action)).toEqual(["employer.created", "employer.archived"]);
  });

  it("lists with search (wildcards escaped), status/country filters and gap-free keyset pagination", async () => {
    const tag = randomUUID().slice(0, 6);
    for (let i = 0; i < 7; i++) await create("bob", emp({ name: `Paged ${tag} ${i}`, country: i % 2 ? "RO" : "AL", status: i < 2 ? "active" : "prospect" }));
    await create("bob", emp({ name: `Paged ${tag} 100%_done` }));
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = j(await get("bob", `/api/v1/employers?limit=3&q=${encodeURIComponent(`Paged ${tag}`)}${cursor ? `&cursor=${cursor}` : ""}`));
      expect(page.total).toBe(8);
      seen.push(...page.items.map((e: { id: string }) => e.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(8);
    expect(new Set(seen).size).toBe(8);
    expect(j(await get("bob", `/api/v1/employers?q=${encodeURIComponent("100%_")}`)).total).toBe(1);
    expect(j(await get("bob", `/api/v1/employers?q=${encodeURIComponent("%")}`)).items.every((e: { name: string }) => e.name.includes("%"))).toBe(true);
    expect(j(await get("bob", `/api/v1/employers?q=${tag}&country=ro`)).total).toBe(3);
    expect(j(await get("bob", `/api/v1/employers?q=${tag}&status=active`)).total).toBe(2);
    expect((await get("bob", "/api/v1/employers?cursor=not-a-cursor")).statusCode).toBe(422);
  });

  it("contacts: add (reachable required), one primary at a time, edit, remove; all scoped to the employer's owner", async () => {
    const e = j(await create("alice", emp()));
    const url = `/api/v1/employers/${e.id}`;
    expect((await addContact("alice", e.id, { fullName: "No Way" })).statusCode).toBe(422); // neither email nor phone
    const c1 = j(await addContact("alice", e.id, { fullName: "Hanna Weber", email: "hanna@example.de", roleTitle: "HR", isPrimary: true }));
    const c2r = await addContact("alice", e.id, { fullName: "Jonas Klein", phone: "+49 30 1234567", isPrimary: true });
    expect(c2r.statusCode).toBe(201);
    const c2 = j(c2r);
    expect(c2.verified).toBe(false);

    let detail = j(await get("alice", url));
    expect(detail.contacts.map((c: { id: string; isPrimary: boolean }) => [c.id, c.isPrimary])).toEqual([[c2.id, true], [c1.id, false]]);
    expect(j(await get("alice", `/api/v1/employers?q=${encodeURIComponent(e.name)}`)).items[0].contactCount).toBe(2);

    const mk = await patch("alice", `${url}/contacts/${c1.id}`, { version: 2, isPrimary: true, phone: "+49 40 7654321" }); // v2: demoted once
    expect(mk.statusCode).toBe(200);
    detail = j(await get("alice", url));
    expect(detail.contacts.filter((c: { isPrimary: boolean }) => c.isPrimary).map((c: { id: string }) => c.id)).toEqual([c1.id]);

    const cleared = await patch("alice", `${url}/contacts/${c2.id}`, { version: j(await get("alice", url)).contacts.find((c: { id: string }) => c.id === c2.id).version, phone: "" });
    expect(cleared.statusCode).toBe(422); // would leave the contact unreachable

    expect((await addContact("bob", e.id, { fullName: "Intruder", email: "x@y.zz" })).statusCode).toBe(404);
    expect((await addContact("viewer", e.id, { fullName: "Viewer", email: "v@y.zz" })).statusCode).toBe(403);
    expect((await patch("bob", `${url}/contacts/${c1.id}`, { version: 3, fullName: "Changed" })).statusCode).toBe(404);
    expect(j(await get("viewer", url)).contacts).toHaveLength(2); // viewer may see them

    const c1v = j(await get("alice", url)).contacts.find((c: { id: string }) => c.id === c1.id).version;
    expect((await patch("alice", `${url}/contacts/${c1.id}`, { version: c1v, archived: true })).statusCode).toBe(200);
    detail = j(await get("alice", url));
    expect(detail.contacts.map((c: { id: string }) => c.id)).toEqual([c2.id]);
    expect((await patch("alice", `${url}/contacts/${c1.id}`, { version: c1v + 1, fullName: "Ghost" })).statusCode).toBe(404);
    // a contact cannot be reached through a different employer's URL
    const other = j(await create("alice", emp()));
    expect((await patch("alice", `/api/v1/employers/${other.id}/contacts/${c2.id}`, { version: 1, fullName: "Moved" })).statusCode).toBe(404);
  });
});
