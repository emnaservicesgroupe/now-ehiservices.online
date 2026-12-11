import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Inside Albania routing to the configured handler (blueprint §07, C15, T06, T07) on a real PostgreSQL, as the app role.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_inside";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: Inside Albania intake", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // owner holds *:*; amani works assigned inquiries; desk triages every inquiry and may approve; bob sees no inquiry.
  const ids = { owner: randomUUID(), amani: randomUUID(), desk: randomUUID(), bob: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", amani: "", desk: "", bob: "" };
  const D1 = randomUUID();

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object, key: string = randomUUID()) =>
    app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": key }), payload: body });
  const get = (who: Who, url: string) => app.inject({ url, headers: h(who) });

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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, `${k}@as.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string, kind: string) =>
      admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,$3)", [u, p, kind]);
    await grant(ids.owner, "*:*", "all");
    for (const p of ["inquiry:view", "inquiry:update", "candidate:view", "candidate:update"]) await grant(ids.amani, p, "assigned");
    for (const p of ["inquiry:view", "inquiry:update", "inquiry:convert"]) await grant(ids.desk, p, "all");
    for (const p of ["candidate:view", "candidate:create"]) await grant(ids.desk, p, "created");
    await grant(ids.bob, "candidate:view", "created");
    await admin.query("INSERT INTO departments (id, legal_entity_id, key, name) VALUES ($1,$2,'inside','Inside Albania')", [D1, E1]);
    await admin.query("INSERT INTO system_settings (key, value) VALUES ('inside_albania', $1)", [JSON.stringify({ handlerUserId: ids.amani, departmentId: D1 })]);

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@as.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  let n = 0;
  const submit = (interest: string, extra: Record<string, string> = {}) =>
    app.inject({ method: "POST", url: "/api/v1/public/inquiries", headers: BROWSER,
      payload: { interest, fullName: "Arta Kola", email: `visitor${++n}@ia.test`, consent: true, ...extra } });
  const latest = async () => (await admin.query("SELECT * FROM inquiries ORDER BY created_at DESC, id DESC LIMIT 1")).rows[0];
  const history = async (id: string) => (await admin.query("SELECT outcome, problem, changed_by FROM inquiry_assignments WHERE inquiry_id=$1 ORDER BY changed_at", [id])).rows;
  const setHandler = (handlerUserId: string | null) =>
    admin.query("UPDATE system_settings SET value = $1 WHERE key = 'inside_albania'", [JSON.stringify({ handlerUserId, departmentId: D1 })]);

  it("a request from inside Albania goes to the handler by id; with no usable handler it waits, flagged (T06)", async () => {
    expect((await submit("albania_inside", { residenceCountry: "Albania", nationality: "Kosovo" })).statusCode).toBe(202);
    const first = await latest();
    expect(first).toMatchObject({ route: "inside_albania", assignment_state: "assigned", assigned_user_id: ids.amani,
      approval_state: "pending", residence_country: "Albania", nationality: "Kosovo", route_conflict: false });
    expect(await history(first.id)).toEqual([{ outcome: "assigned", problem: null, changed_by: null }]);
    // Amani sees it; Bob does not; desk sees everything
    expect(j(await get("amani", "/api/v1/inquiries")).items.map((i: any) => i.id)).toEqual([first.id]);
    expect(j(await get("bob", "/api/v1/inquiries")).items).toEqual([]);
    expect(j(await get("desk", `/api/v1/inquiries?assignment=handler`)).items[0]).toMatchObject({ id: first.id, assignedUserName: "amani" });

    await admin.query("UPDATE users SET status='disabled' WHERE id=$1", [ids.amani]);
    await submit("albania_inside");
    const second = await latest();
    expect(second).toMatchObject({ route: "inside_albania", assignment_state: "needs_assignment", assigned_user_id: null });
    expect(await history(second.id)).toEqual([{ outcome: "needs_assignment", problem: "user_inactive", changed_by: null }]);
    expect((await admin.query("SELECT 1 FROM audit_events WHERE action='inquiry.needs_assignment' AND subject_id=$1", [second.id])).rowCount).toBe(1);
    expect(j(await get("desk", "/api/v1/inquiries?assignment=unassigned")).items.map((i: any) => i.id)).toContain(second.id);
    await admin.query("UPDATE users SET status='active' WHERE id=$1", [ids.amani]);
  });

  it("residence that disagrees with the chosen path is flagged, not moved; abroad requests are not routed to her", async () => {
    await submit("albania_inside", { residenceCountry: "Germany" });
    expect(await latest()).toMatchObject({ route: "inside_albania", route_conflict: true });
    await submit("albania_abroad", { residenceCountry: "Albania" });
    expect(await latest()).toMatchObject({ route: "abroad", route_conflict: true, assignment_state: "not_applicable", assigned_user_id: null });
  });

  it("only the owner moves a request to Inside Albania; a repeat writes nothing; a move without a handler shows as failed", async () => {
    await submit("other");
    const q = await latest();
    expect((await post("desk", `/api/v1/inquiries/${q.id}/assign-inside-albania`, {})).statusCode).toBe(403);
    const r = await post("owner", `/api/v1/inquiries/${q.id}/assign-inside-albania`, {});
    expect(r.statusCode).toBe(200);
    expect(j(r)).toMatchObject({ outcome: "assigned", inquiry: { route: "inside_albania", assignedUserName: "amani", source: "website" } });
    await post("owner", `/api/v1/inquiries/${q.id}/assign-inside-albania`, {});
    expect((await history(q.id)).length).toBe(1);
    const hist = j(await get("owner", `/api/v1/inquiries/${q.id}/assignments`)).items;
    expect(hist[0]).toMatchObject({ outcome: "assigned", newUserName: "amani", changedByName: "owner", oldRoute: "general" });

    await submit("employer");
    const q2 = await latest();
    await setHandler(null);
    const f = await post("owner", `/api/v1/inquiries/${q2.id}/assign-inside-albania`, {});
    expect(j(f)).toMatchObject({ outcome: "failed", problem: "not_configured", inquiry: { assignmentState: "failed" } });
    expect(j(await get("owner", "/api/v1/inquiries?assignment=failed")).items.map((i: any) => i.id)).toEqual([q2.id]);
    await setHandler(ids.amani);
    expect(j(await post("owner", `/api/v1/inquiries/${q2.id}/assign-inside-albania`, {})).outcome).toBe("assigned");
    expect((await history(q2.id)).map((x) => x.outcome)).toEqual(["failed", "assigned"]);
  });

  it("a handler without inquiry rights is not used", async () => {
    await setHandler(ids.bob);
    expect(j(await get("owner", "/api/v1/settings/inside-albania"))).toMatchObject({ handlerUserId: ids.bob, problem: "no_permission" });
    await submit("albania_inside");
    expect(await latest()).toMatchObject({ assignment_state: "needs_assignment", assigned_user_id: null });
    expect((await get("desk", "/api/v1/settings/inside-albania")).statusCode).toBe(403);
    expect((await app.inject({ method: "PUT", url: "/api/v1/settings/inside-albania", headers: h("desk"), payload: { handlerUserId: ids.desk, departmentId: null } })).statusCode).toBe(403);
    const put = await app.inject({ method: "PUT", url: "/api/v1/settings/inside-albania", headers: h("owner"), payload: { handlerUserId: ids.amani, departmentId: D1 } });
    expect(j(put)).toMatchObject({ handlerUserId: ids.amani, handlerName: "amani", problem: null });
  });

  it("approval makes exactly one candidate, even twice at once, and the handler cannot approve her own (T07)", async () => {
    await submit("albania_inside", { phone: "+355 69 123 4567" });
    const q = await latest();
    expect((await post("amani", `/api/v1/inquiries/${q.id}/convert`, {})).statusCode).toBe(403);
    expect((await post("bob", `/api/v1/inquiries/${q.id}/convert`, {})).statusCode).toBe(404);
    const [a, b] = await Promise.all([post("desk", `/api/v1/inquiries/${q.id}/convert`, {}), post("desk", `/api/v1/inquiries/${q.id}/convert`, {})]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(j(a).candidateId).toBe(j(b).candidateId);
    const c = (await admin.query("SELECT * FROM candidates WHERE id=$1", [j(a).candidateId])).rows[0];
    expect(c).toMatchObject({ given_names: "Arta", family_name: "Kola", department_id: D1, assignee_user_id: ids.amani, creator_user_id: ids.desk });
    expect((await admin.query("SELECT count(*)::int AS n FROM candidates WHERE given_names='Arta'")).rows[0].n).toBe(1);
    expect((await admin.query("SELECT kind FROM candidate_contacts WHERE candidate_id=$1 ORDER BY kind", [c.id])).rows.map((r) => r.kind)).toEqual(["email", "phone"]);
    expect(j(a).inquiry).toMatchObject({ approvalState: "converted", candidateId: c.id });
    // Amani keeps working the candidate she was given
    expect((await get("amani", `/api/v1/candidates/${c.id}`)).statusCode).toBe(200);
    // and a converted request is not moved again
    expect((await post("owner", `/api/v1/inquiries/${q.id}/assign-inside-albania`, {})).statusCode).toBe(409);
  });

  it("approval can link an existing candidate instead, but never one already linked or out of sight", async () => {
    await submit("albania_inside");
    const q1 = await latest();
    const mine = j(await post("desk", "/api/v1/candidates", { legalEntityId: E1, givenNames: "Besa", familyName: "Hoxha" })).id;
    const r = await post("desk", `/api/v1/inquiries/${q1.id}/convert`, { candidateId: mine });
    expect(j(r).candidateId).toBe(mine);
    await submit("albania_inside");
    const q2 = await latest();
    const again = await post("desk", `/api/v1/inquiries/${q2.id}/convert`, { candidateId: mine });
    expect(again.statusCode).toBe(409);
    expect(j(again).error.code).toBe("rule.inquiry_candidate_linked");
    const hidden = (await admin.query("SELECT id FROM candidates WHERE creator_user_id <> $1 LIMIT 1", [ids.desk])).rows[0];
    const r2 = await post("desk", `/api/v1/inquiries/${q2.id}/convert`, { candidateId: hidden?.id ?? randomUUID() });
    expect(j(r2).error.code).toBe("rule.inquiry_candidate");
  });

  it("the app role cannot write routing columns or rewrite the history directly", async () => {
    await submit("albania_inside");
    const q = await latest();
    await expect(appPool.query("UPDATE inquiries SET assigned_user_id = NULL WHERE id=$1", [q.id])).rejects.toThrow(/permission denied/);
    await expect(appPool.query("DELETE FROM inquiry_assignments")).rejects.toThrow(/permission denied/);
    await expect(appPool.query("SELECT * FROM system_settings")).rejects.toThrow(/permission denied/);
  });
});

