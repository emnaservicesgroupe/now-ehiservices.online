import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";
import { COUNTERS } from "../../crm/lib/counters";

// The dashboard: world clocks (who may read and change them) and the operating counters (each number equals the list it opens,
// is limited to what the signed-in person may see, and matches the database). Synthetic people only.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_dashboard";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";
const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: dashboard", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", bob: "" };
  const j = (r: { body: string }) => JSON.parse(r.body);
  const get = (who: Who, url: string) => app.inject({ url, headers: { authorization: `Bearer ${tokens[who]}` } });
  const put = (who: Who, url: string, payload: object) => app.inject({ method: "PUT", url, headers: { authorization: `Bearer ${tokens[who]}`, ...BROWSER }, payload });
  const cand = async (owner: string, name: string, ageDays = 0) => {
    const id = randomUUID();
    await admin.query(`INSERT INTO candidates (id, legal_entity_id, file_no, given_names, family_name, creator_user_id, owner_user_id, created_at)
                       VALUES ($1,$2,gb.next_file_no($2),$3,'Dash',$4,$4, now() - make_interval(days => $5))`, [id, E1, name, owner, ageDays]);
    return id;
  };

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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner) VALUES ($1,$2,$3,$4)", [id, `${k}@dash.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'*:*','all')", [ids.owner]);
    for (const u of [ids.alice, ids.bob]) {
      for (const p of ["candidate:view", "application:view"]) await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'created'), ($1,$2,'assigned')", [u, p]);
    }
    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@dash.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);
  afterAll(async () => { await app?.close(); await appPool?.end(); await authPool?.end(); await admin?.end(); });

  it("everyone signed in sees the same starting clocks; nobody signed out sees any", async () => {
    const r = await get("alice", "/api/v1/settings/world-clocks");
    expect(r.statusCode).toBe(200);
    expect(j(r).clocks.map((c: any) => c.zone)).toEqual(["Europe/Tirane", "Africa/Tunis", "America/Toronto", "America/New_York"]);
    expect(j(r).canEdit).toBe(false);
    expect(j(await get("owner", "/api/v1/settings/world-clocks")).canEdit).toBe(true);
    expect((await app.inject({ url: "/api/v1/settings/world-clocks" })).statusCode).toBe(401);
  });

  it("only the owner changes the clocks; the order is kept, bad zones and duplicates are refused, every change is in the audit trail", async () => {
    const list = [{ zone: "Europe/Bucharest", label: "Bucharest" }, { zone: "America/Vancouver", label: "Vancouver" }, { zone: "Africa/Casablanca", label: "Casablanca" }];
    expect((await put("alice", "/api/v1/settings/world-clocks", { clocks: list })).statusCode).toBe(403);
    expect((await put("owner", "/api/v1/settings/world-clocks", { clocks: list })).statusCode).toBe(200);
    expect(j(await get("bob", "/api/v1/settings/world-clocks")).clocks).toEqual(list);   // everyone sees the owner's choice, in the owner's order
    expect(j(await put("owner", "/api/v1/settings/world-clocks", { clocks: [{ zone: "Mars/Olympus", label: "Mars" }] })).error.code).toBe("rule.clocks_zone");
    expect(j(await put("owner", "/api/v1/settings/world-clocks", { clocks: [list[0], list[0]] })).error.code).toBe("rule.clocks_duplicate");
    expect((await put("owner", "/api/v1/settings/world-clocks", { clocks: [{ zone: "Europe/Tirane", label: "x".repeat(41) }] })).statusCode).toBe(422);
    const many = Array.from({ length: 13 }, (_, i) => ({ zone: `Etc/GMT+${i}`, label: `z${i}` }));
    expect((await put("owner", "/api/v1/settings/world-clocks", { clocks: many })).statusCode).toBe(422);
    expect((await put("owner", "/api/v1/settings/world-clocks", { clocks: list, extra: 1 })).statusCode).toBe(422);   // no unknown fields
    expect(j(await get("bob", "/api/v1/settings/world-clocks")).clocks).toEqual(list);   // the refused attempts changed nothing
    expect(Number((await admin.query("SELECT count(*) FROM audit_events WHERE action='settings.world_clocks_changed'")).rows[0].count)).toBe(1);
    expect((await put("owner", "/api/v1/settings/world-clocks", { clocks: [] })).statusCode).toBe(200);   // an empty list is allowed
    expect(j(await get("alice", "/api/v1/settings/world-clocks")).clocks).toEqual([]);
  });

  it("each counter number is the total of the list its link opens, equals the database, and is limited to what the person may see", async () => {
    const a1 = await cand(ids.alice, "A1"), a2 = await cand(ids.alice, "A2"), a3 = await cand(ids.alice, "A3", 30), b1 = await cand(ids.bob, "B1");
    const emp = randomUUID();
    await admin.query("INSERT INTO employers (id, legal_entity_id, name, creator_user_id) VALUES ($1,$2,'Dash Employer',$3)", [emp, E1, ids.owner]);
    // A new application always starts as "applied" (a trigger sees to it); the owner's recorded correction moves it to the status under test.
    const apply = async (c: string, status: string, pos: string) => {
      await admin.query("INSERT INTO employer_applications (legal_entity_id, candidate_id, employer_id, position, submitted_by) VALUES ($1,$2,$3,$4,$5)", [E1, c, emp, pos, ids.owner]);
      await admin.query("BEGIN");
      await admin.query("SELECT set_config('app.actor_id', $1, true), set_config('app.status_correction', 'on', true), set_config('app.status_reason', 'test set-up', true)", [ids.owner]);
      await admin.query("UPDATE employer_applications SET status = $1 WHERE candidate_id = $2", [status, c]);
      await admin.query("COMMIT");
    };
    await apply(a1, "waiting_review", "Welder"); await apply(a2, "visa_applied", "Welder"); await apply(a3, "waiting_review", "Welder"); await apply(b1, "rejected", "Welder");

    const ep = (key: string) => COUNTERS.find((c) => c.key === key)!.endpoint("e")!;
    const total = async (who: Who, key: string) => {
      const r = await get(who, ep(key));
      expect(r.statusCode, key).toBe(200);
      return COUNTERS.find((c) => c.key === key)!.count(j(r));
    };
    const dbCount = async (sql: string) => Number((await admin.query(sql)).rows[0].n);

    // the link opens the list with exactly the counter's filter (only the page size differs)
    for (const c of COUNTERS.filter((x) => x.endpoint("e")!.includes("/candidates") || x.endpoint("e")!.includes("/jobs"))) {
      const apiParams = new URL(c.endpoint("e")!, "http://x").searchParams; apiParams.delete("limit");
      const linkParams = new URL(c.href, "http://x").searchParams;
      expect(Object.fromEntries(apiParams), c.key).toEqual(Object.fromEntries(linkParams));
    }

    // owner: everything, and equal to the database
    expect(await total("owner", "newCandidates")).toBe(await dbCount("SELECT count(*) n FROM candidates WHERE created_at >= now() - interval '7 days'"));
    expect(await total("owner", "newCandidates")).toBe(3);                      // A1, A2, B1: A3 is 30 days old
    expect(await total("owner", "waitingReview")).toBe(await dbCount("SELECT count(DISTINCT candidate_id) n FROM employer_applications WHERE status='waiting_review'"));
    expect(await total("owner", "waitingReview")).toBe(2);
    expect(await total("owner", "waitingVisa")).toBe(1);
    expect(await total("owner", "rejected")).toBe(1);
    expect(await total("owner", "approved")).toBe(0);                            // nothing accepted: zero, not a guess
    expect(await total("owner", "sentToEmployers")).toBe(await dbCount("SELECT count(DISTINCT candidate_id) n FROM employer_applications"));
    expect(await total("owner", "sentToEmployers")).toBe(4);
    // staff see only their own people: alice's counters never include bob's rejected candidate, bob's never include alice's
    expect(await total("alice", "newCandidates")).toBe(2);
    expect(await total("alice", "rejected")).toBe(0);
    expect(await total("alice", "waitingReview")).toBe(2);
    expect(await total("alice", "sentToEmployers")).toBe(3);
    expect(await total("bob", "newCandidates")).toBe(1);
    expect(await total("bob", "rejected")).toBe(1);
    expect(await total("bob", "waitingReview")).toBe(0);
    // and the list behind each number holds the same people
    const list = j(await get("alice", "/api/v1/candidates?limit=25&applicationStatus=waiting_review"));
    expect(list.items.map((x: any) => x.givenNames).sort()).toEqual(["A1", "A3"]);
    expect(list.total).toBe(2);
    // pending interviews: the total is the size of the list it comes with
    const iv = j(await get("owner", "/api/v1/interviews?scope=upcoming&limit=100"));
    expect(iv.total).toBe(iv.items.length);
  });

  it("the created-within filter only takes whole days between 1 and 365", async () => {
    for (const bad of ["0", "366", "abc", "-1", "1.5"]) expect((await get("owner", `/api/v1/candidates?createdWithinDays=${bad}`)).statusCode, bad).toBe(422);
    expect((await get("owner", "/api/v1/candidates?createdWithinDays=30")).statusCode).toBe(200);
  });
});
