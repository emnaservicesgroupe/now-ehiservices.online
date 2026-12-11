import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Agencies (blueprint §10, C03, C04): who sees which agency, follow-ups, reassignment, and the agency on a candidate.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_agencies";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: agencies", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // owner holds *:*; alice and bob each see only the agencies they are responsible for; plain sees candidates but no agency.
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), plain: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", bob: "", plain: "" };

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
    for (const u of [ids.alice, ids.bob]) {
      for (const p of ["candidate:view", "candidate:create", "candidate:update"]) await grant(u, p, "created");
      for (const p of ["agency:view", "agency:create", "agency:update"]) await grant(u, p, "assigned");
    }
    await grant(ids.plain, "candidate:view", "all");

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

  const create = (who: Who, extra: object = {}) =>
    post(who, "/api/v1/agencies", { legalEntityId: E1, name: `Agency ${randomUUID().slice(0, 6)}`, country: "np", ...extra });
  const patch = (who: Who, id: string, body: object) =>
    app.inject({ method: "PATCH", url: `/api/v1/agencies/${id}`, headers: h(who, { "idempotency-key": randomUUID() }), payload: body });
  const cand = async (who: Who = "alice") =>
    j(await post(who, "/api/v1/candidates", { legalEntityId: E1, givenNames: "Arta", familyName: `Kola ${randomUUID().slice(0, 4)}` })).id as string;
  const active = async (who: Who = "alice") => {
    const a = j(await create(who, { phone: "+977 1 400 0000", email: "Office@Agency.test" }));
    return j(await patch(who, a.id, { version: a.version, status: "active" }));
  };

  it("staff see only the agencies they are responsible for; the owner's own agency stays management-only", async () => {
    const mine = await create("alice");
    expect(mine.statusCode).toBe(201);
    expect(j(mine).owner.id).toBe(ids.alice);
    const own = j(await create("owner"));
    expect(own.owner).toBeNull();
    expect((await get("bob", `/api/v1/agencies/${j(mine).id}`)).statusCode).toBe(404);
    expect((await get("alice", `/api/v1/agencies/${own.id}`)).statusCode).toBe(404);
    const list = j(await get("alice", "/api/v1/agencies?limit=200")).items.map((a: any) => a.id);
    expect(list).toContain(j(mine).id);
    expect(list).not.toContain(own.id);
    expect(j(await get("owner", "/api/v1/agencies?owner=unassigned&limit=200")).items.map((a: any) => a.id)).toContain(own.id);
    expect((await create("plain")).statusCode).toBe(403);
  });

  it("an agency becomes active only with official contacts; numbers and e-mails are normalised", async () => {
    const a = j(await create("alice"));
    const r = await patch("alice", a.id, { version: a.version, status: "active" });
    expect(r.statusCode).toBe(409);
    expect(j(r).error.code).toBe("rule.agency_contacts_required");
    expect(j(await create("alice", { phone: "12345" })).error.code).toBe("rule.agency_phone");
    const ok = await active();
    expect(ok.status).toBe("active");
    expect(ok.phone).toBe("+97714000000");
    expect(ok.email).toBe("office@agency.test");
    // Suspending is the owner's decision.
    expect((await patch("alice", ok.id, { version: ok.version, status: "suspended" })).statusCode).toBe(403);
    expect(j(await patch("owner", ok.id, { version: ok.version, status: "suspended" })).status).toBe("suspended");
    const hist = j(await get("alice", `/api/v1/agencies/${ok.id}`));
    expect(hist.status).toBe("suspended");
  });

  it("a second agency with the same phone is flagged for review, never blocked", async () => {
    const phone = `+355 69 ${Math.floor(1000000 + Math.random() * 8999999)}`;
    const first = j(await create("alice", { phone }));
    const second = j(await create("bob", { phone }));
    expect(second.needsReview).toBe(true);
    expect(first.id).not.toBe(second.id);
    expect(j(await get("owner", "/api/v1/agencies?review=1&limit=200")).items.map((a: any) => a.id)).toContain(second.id);
    // Only the owner clears the flag.
    expect((await patch("bob", second.id, { version: second.version, needsReview: false })).statusCode).toBe(403);
    expect(j(await patch("owner", second.id, { version: second.version, needsReview: false })).needsReview).toBe(false);
  });

  it("follow-ups: today and overdue lists, a note to close, and reassignment moves open ones", async () => {
    const a = j(await create("alice"));
    const now = Date.now();
    const overdue = j(await post("alice", `/api/v1/agencies/${a.id}/follow-ups`, { dueAt: new Date(now - 3 * 86_400_000).toISOString(), purpose: "Ask for passports" }));
    const later = j(await post("alice", `/api/v1/agencies/${a.id}/follow-ups`, { dueAt: new Date(now + 5 * 86_400_000).toISOString(), purpose: "Contract copy" }));
    expect(overdue.assignee.id).toBe(ids.alice);
    expect(j(await get("alice", "/api/v1/agency-follow-ups?due=overdue")).items.map((f: any) => f.id)).toContain(overdue.id);
    expect(j(await get("alice", "/api/v1/agency-follow-ups?due=overdue")).items.map((f: any) => f.id)).not.toContain(later.id);
    expect(j(await get("alice", "/api/v1/agencies?followUp=overdue&limit=200")).items.map((x: any) => x.id)).toContain(a.id);
    const noNote = await post("alice", `/api/v1/agency-follow-ups/${overdue.id}`, { version: overdue.version, action: "done", note: " " });
    expect(j(noNote).error.code).toBe("rule.follow_up_note");
    const done = j(await post("alice", `/api/v1/agency-follow-ups/${overdue.id}`, { version: overdue.version, action: "done", note: "Got 3 passports" }));
    expect(done.state).toBe("done");

    // Only the owner reassigns, with a reason; the open follow-up moves with the agency and Alice loses access.
    const cur = j(await get("alice", `/api/v1/agencies/${a.id}`));
    expect((await post("alice", `/api/v1/agencies/${a.id}/reassign`, { version: cur.version, userId: ids.bob, reason: "x" })).statusCode).toBe(403);
    expect(j(await post("owner", `/api/v1/agencies/${a.id}/reassign`, { version: cur.version, userId: ids.bob, reason: " " })).error.code).toBe("rule.agency_reason");
    const moved = j(await post("owner", `/api/v1/agencies/${a.id}/reassign`, { version: cur.version, userId: ids.bob, reason: "Bob covers Nepal now" }));
    expect(moved.owner.id).toBe(ids.bob);
    expect((await get("alice", `/api/v1/agencies/${a.id}`)).statusCode).toBe(404);
    const bobs = j(await get("bob", `/api/v1/agencies/${a.id}/follow-ups`)).items;
    expect(bobs.find((f: any) => f.id === later.id).assignee.id).toBe(ids.bob);
    const hist = j(await get("bob", `/api/v1/agencies/${a.id}/history`)).items;
    const ev = hist.find((e: any) => e.kind === "owner");
    expect(ev.reason).toBe("Bob covers Nepal now");
    expect(ev.detail.toName).toBe("bob");
    expect(ev.detail.followUpsMoved).toBe(1);
  });

  it("an agency candidate has no personal contacts; only the owner switches a candidate back to direct", async () => {
    const ag = await active();
    const direct = await cand();
    const ph = await post("alice", `/api/v1/candidates/${direct}/contacts`, { kind: "phone", value: "+355 69 111 2222" });
    expect(ph.statusCode).toBe(201);
    expect(j(await post("alice", `/api/v1/candidates/${direct}/agency`, { agencyId: ag.id })).error.code).toBe("rule.agency_personal_contacts");

    const c = await cand();
    const linked = j(await post("alice", `/api/v1/candidates/${c}/agency`, { agencyId: ag.id }));
    expect(linked.agency.name).toBe(ag.name);
    expect(linked.agency.contactsVisible).toBe(true);
    const blocked = await post("alice", `/api/v1/candidates/${c}/contacts`, { kind: "phone", value: "+355 69 333 4444" });
    expect(j(blocked).error.code).toBe("rule.agency_candidate_contact");
    // The agency's official number is still allowed.
    expect((await post("alice", `/api/v1/candidates/${c}/contacts`, { kind: "phone", value: "+977 1 400 0000", scope: "agency_official" })).statusCode).toBe(201);

    // Bob cannot link Alice's candidate to anything, nor link his candidate to Alice's agency.
    const bc = await cand("bob");
    expect((await post("bob", `/api/v1/candidates/${bc}/agency`, { agencyId: ag.id })).statusCode).toBe(404);
    expect((await post("alice", `/api/v1/candidates/${c}/agency`, { agencyId: null, reason: "direct now" })).statusCode).toBe(403);
    expect(j(await post("owner", `/api/v1/candidates/${c}/agency`, { agencyId: null })).error.code).toBe("rule.agency_reason");
    expect(j(await post("owner", `/api/v1/candidates/${c}/agency`, { agencyId: null, reason: "Came to the office directly" })).agency).toBeNull();

    // A viewer who is not responsible for the agency sees its name but not its contacts.
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'candidate:view','all')", [ids.bob]);
    const c2 = await cand();
    await post("alice", `/api/v1/candidates/${c2}/agency`, { agencyId: ag.id });
    const seen = j(await get("bob", `/api/v1/candidates/${c2}/agency`)).agency;
    expect(seen.name).toBe(ag.name);
    expect(seen.contactsVisible).toBe(false);
    expect(seen.phone).toBeNull();
    expect(seen.email).toBeNull();
  });

  it("the app role cannot write agencies, their history or a candidate's agency directly", async () => {
    const a = j(await create("alice"));
    const c = await cand();
    const app = new Client({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login") });
    await app.connect();
    try {
      for (const sql of [
        `UPDATE agencies SET owner_user_id = NULL WHERE id = '${a.id}'`,
        `INSERT INTO agency_events (agency_id, kind, actor_id) VALUES ('${a.id}', 'status', '${ids.alice}')`,
        `DELETE FROM agency_follow_ups`,
      ]) {
        await expect(app.query(sql)).rejects.toThrow();
      }
      await app.query("BEGIN");
      await app.query("SELECT set_config('app.actor_id', $1, true)", [ids.owner]);
      await expect(app.query(`UPDATE candidates SET agency_id = '${a.id}' WHERE id = '${c}'`)).rejects.toThrow();
      await app.query("ROLLBACK");
    } finally {
      await app.end();
    }
    const ev = await admin.query("SELECT id FROM agency_events WHERE agency_id=$1", [a.id]);
    await expect(admin.query("DELETE FROM agency_events WHERE id=$1", [ev.rows[0].id])).rejects.toThrow();
  });
});
