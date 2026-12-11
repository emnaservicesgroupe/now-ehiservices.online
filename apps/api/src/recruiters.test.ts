import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Recruitment companies, their deals and the source of each candidate (Mohamed's 2026-12-11 list, item 3):
// a recruitment company is paid per candidate, a direct employer candidate costs nothing to recruit, a candidate has
// one source, the deal in force when linked is kept, and only the owner changes a set source or corrects a cost.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_recruiters";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: recruitment companies and candidate source", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // alice = staff (edits candidates, manages recruiters); bob = accountant (sees costs); carol only reads candidates.
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), carol: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", bob: "", carol: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object, key: string = randomUUID()) =>
    app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": key }), payload: body });
  const put = (who: Who, url: string, body: object) => app.inject({ method: "PUT", url, headers: h(who), payload: body });
  const patch = (who: Who, url: string, body: object) => app.inject({ method: "PATCH", url, headers: h(who), payload: body });
  const get = (who: Who, url: string) => app.inject({ url, headers: h(who) });
  const code = (r: { body: string }) => j(r).error?.code;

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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, `${k}@rec.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u, p]);
    await grant(ids.owner, "*:*");
    for (const p of ["candidate:view", "candidate:update", "candidate:create", "recruiter:view", "recruiter:manage", "employer:view", "employer:create"]) await grant(ids.alice, p);
    for (const p of ["candidate:view", "recruiter:view", "price:view_cost"]) await grant(ids.bob, p);
    await grant(ids.carol, "candidate:view");

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@rec.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  const candidate = async (who: Who = "owner") =>
    j(await post(who, "/api/v1/candidates", { legalEntityId: E1, givenNames: "Ram", familyName: `Thapa ${randomUUID().slice(0, 6)}` })).id as string;
  const recruiter = async (name: string, c = "NP") => {
    const r = await post("alice", "/api/v1/recruiters", { legalEntityId: E1, name, country: c, contactPerson: "Hari", phone: "+977 980 000 0000" });
    expect(r.statusCode).toBe(201);
    return j(r).id as string;
  };

  it("staff with recruiter:manage add companies; duplicates and outsiders are refused", async () => {
    const id = await recruiter("Kathmandu Manpower");
    expect(code(await post("alice", "/api/v1/recruiters", { legalEntityId: E1, name: " kathmandu manpower ", country: "np" }))).toBe("rule.recruiter_duplicate");
    expect((await post("carol", "/api/v1/recruiters", { legalEntityId: E1, name: "Nope", country: "NP" })).statusCode).toBe(403);
    expect((await get("carol", `/api/v1/recruiters?legalEntityId=${E1}`)).statusCode).toBe(200);
    expect(j(await get("carol", `/api/v1/recruiters?legalEntityId=${E1}`)).items).toHaveLength(0);
    const list = j(await get("alice", `/api/v1/recruiters?legalEntityId=${E1}`)).items;
    const me = list.find((x: any) => x.id === id);
    expect(me.phone).toMatch(/^\+977/);
    const p = await patch("alice", `/api/v1/recruiters/${id}`, { version: me.version, city: "Kathmandu" });
    expect(p.statusCode).toBe(200);
    expect(j(p).city).toBe("Kathmandu");
    expect(code(await patch("alice", `/api/v1/recruiters/${id}`, { version: me.version, city: "Old" }))).toBe("conflict.version");
  });

  it("only the owner sets deals; amounts show to the owner and cost viewers only", async () => {
    const id = await recruiter("Pokhara Recruit");
    expect((await post("alice", `/api/v1/recruiters/${id}/deals`, { costPerCandidate: "300", currency: "EUR" })).statusCode).toBe(403);
    expect((await post("owner", `/api/v1/recruiters/${id}/deals`, { costPerCandidate: "300", currency: "EUR", advance: "400" })).statusCode).toBe(422);
    const d = await post("owner", `/api/v1/recruiters/${id}/deals`, { costPerCandidate: "300", currency: "eur", advance: "100", balanceDue: "visa_received" });
    expect(d.statusCode).toBe(201);
    expect(j(d).items[0]).toMatchObject({ costPerCandidate: "300.00", currency: "EUR", advance: "100.00", balanceDue: "visa_received" });
    expect(code(await post("owner", `/api/v1/recruiters/${id}/deals`, { costPerCandidate: "250", currency: "EUR" }))).toBe("rule.recruiter_deal_overlap");
    const mine = (who: Who) => get(who, `/api/v1/recruiters?legalEntityId=${E1}`).then((r) => j(r).items.find((x: any) => x.id === id));
    expect((await mine("owner")).deal.costPerCandidate).toBe("300.00");
    expect((await mine("bob")).deal.costPerCandidate).toBe("300.00");
    expect((await mine("alice")).deal.costPerCandidate).toBeNull();
    expect((await get("alice", `/api/v1/recruiters/${id}/deals`)).statusCode).toBe(403);
    expect((await get("bob", `/api/v1/recruiters/${id}/deals`)).statusCode).toBe(200);
  });

  it("a recruiter candidate keeps the deal in force when linked; a direct employer candidate costs nothing", async () => {
    const id = await recruiter("Chitwan Jobs");
    await post("owner", `/api/v1/recruiters/${id}/deals`, { costPerCandidate: "500", currency: "EUR", advance: "200" });
    const c = await candidate("alice");
    expect(j(await get("alice", `/api/v1/candidates/${c}/source`)).kind).toBe("direct");
    const opts = j(await get("alice", `/api/v1/recruiters/options?legalEntityId=${E1}`)).items;
    expect(opts.some((o: any) => o.id === id)).toBe(true);
    const s = await put("alice", `/api/v1/candidates/${c}/source`, { kind: "recruiter", partnerId: id });
    expect(s.statusCode).toBe(200);
    expect(j(s)).toMatchObject({ kind: "recruiter", costState: "hidden", cost: null, partner: { id, name: "Chitwan Jobs" } });
    expect(j(await get("owner", `/api/v1/candidates/${c}/source`))).toMatchObject({ costState: "set", cost: "500.00", advance: "200.00", balance: "300.00", currency: "EUR" });
    // A later deal does not change what this candidate costs.
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    expect((await post("owner", `/api/v1/recruiters/${id}/deals`, { costPerCandidate: "650", currency: "EUR", validFrom: tomorrow })).statusCode).toBe(201);
    expect(j(await get("bob", `/api/v1/candidates/${c}/source`)).cost).toBe("500.00");
    // Changing a set source is the owner's, with a reason.
    const emp = j(await post("alice", "/api/v1/employers", { legalEntityId: E1, name: `Hotel Adriatik ${randomUUID().slice(0, 4)}` })).id as string;
    expect((await put("alice", `/api/v1/candidates/${c}/source`, { kind: "employer", partnerId: emp })).statusCode).toBe(403);
    expect(code(await put("owner", `/api/v1/candidates/${c}/source`, { kind: "employer", partnerId: emp }))).toBe("rule.source_reason");
    const e = await put("owner", `/api/v1/candidates/${c}/source`, { kind: "employer", partnerId: emp, reason: "The hotel sent him to us" });
    expect(j(e)).toMatchObject({ kind: "employer", costState: "free", cost: "0.00", partner: { id: emp } });
    expect(j(await get("carol", `/api/v1/candidates/${c}/source`))).toMatchObject({ kind: "employer", cost: "0.00" });
    expect(code(await put("owner", `/api/v1/candidates/${c}/source`, { kind: "employer", partnerId: emp, reason: "again" }))).toBe("rule.source_no_change");
    const audit = await admin.query("SELECT detail FROM audit_events WHERE action = 'candidate.source_set' AND subject_id = $1 ORDER BY id", [c]);
    expect(audit.rows.map((r) => r.detail.to)).toEqual(["recruiter", "employer"]);
  });

  it("the owner corrects a cost with a reason; agency candidates, bad partners and direct writes are refused", async () => {
    const id = await recruiter("Biratnagar HR");
    const c = await candidate();
    // No deal yet: the source is set, the cost waits for the owner.
    expect(j(await put("owner", `/api/v1/candidates/${c}/source`, { kind: "recruiter", partnerId: id })).costState).toBe("unset");
    expect((await post("alice", `/api/v1/candidates/${c}/recruitment-cost`, { cost: "350", currency: "EUR", reason: "agreed by phone" })).statusCode).toBe(403);
    expect((await post("owner", `/api/v1/candidates/${c}/recruitment-cost`, { cost: "350", currency: "EUR", reason: "x" })).statusCode).toBe(422);
    const fixed = await post("owner", `/api/v1/candidates/${c}/recruitment-cost`, { cost: "350", advance: "50", currency: "EUR", reason: "agreed by phone" });
    expect(j(fixed)).toMatchObject({ costState: "set", cost: "350.00", balance: "300.00", costReason: "agreed by phone" });

    const other = await candidate();
    expect(code(await put("owner", `/api/v1/candidates/${other}/source`, { kind: "recruiter", partnerId: randomUUID() }))).toBe("rule.source_partner");
    expect((await put("owner", `/api/v1/candidates/${other}/source`, { kind: "recruiter" })).statusCode).toBe(422);
    const ag = (await admin.query("INSERT INTO agencies (legal_entity_id, name, country, creator_user_id) VALUES ($1,'Agency R','NP',$2) RETURNING id", [E1, ids.owner])).rows[0].id;
    await admin.query("UPDATE candidates SET agency_id = $1 WHERE id = $2", [ag, other]);
    expect(code(await put("owner", `/api/v1/candidates/${other}/source`, { kind: "recruiter", partnerId: id }))).toBe("rule.source_agency");
    expect(j(await get("owner", `/api/v1/candidates/${other}/source`))).toMatchObject({ kind: "agency", partner: { id: ag } });

    // gb_app cannot write these columns or tables directly.
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.actor_id', $1, true)", [ids.owner]);
      await expect(db.query("UPDATE candidates SET recruiter_id = NULL WHERE id = $1", [c])).rejects.toThrow();
      await db.query("ROLLBACK");
      await expect(db.query("SELECT * FROM recruiter_deals")).rejects.toThrow(/permission denied/);
      await expect(db.query("DELETE FROM candidate_recruitment_costs")).rejects.toThrow(/permission denied/);
    } finally {
      await db.query("ROLLBACK").catch(() => undefined);
      db.release();
    }
  });
});
