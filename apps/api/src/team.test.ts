import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Team and access: accounts, setup links, grants per department, agency portal accounts (item 10).
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_team";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: team and access", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // alice is ordinary staff (no access settings); the owner manages everyone.
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), carol: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", bob: "", carol: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object, key: string = randomUUID()) =>
    app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": key }), payload: body });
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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, `${k}@team.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u, p]);
    await grant(ids.owner, "*:*");
    for (const p of ["candidate:view", "candidate:update", "candidate:create"]) await grant(ids.alice, p);

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@team.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  const login = async (email: string, pw: string) =>
    app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email, password: pw } });
  const setup = (code: string, pw: string) => app.inject({ method: "POST", url: "/api/v1/auth/setup-account", headers: BROWSER, payload: { code, password: pw } });
  const as = (tok: string, url: string, method: "GET" | "POST" = "GET", payload?: object) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${tok}`, ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}) }, ...(payload ? { payload } : {}) });
  const NEWPW = "Correct-Horse-Battery-77";
  let dina = "", dinaTok = "", d1 = "", d2 = "", c1 = "", c2 = "";

  it("only the owner opens accounts; the person sets a password through a one-time link", async () => {
    expect((await get("alice", "/api/v1/team")).statusCode).toBe(403);
    expect((await post("alice", "/api/v1/team/accounts", { email: "x@team.test", displayName: "X" })).statusCode).toBe(403);
    const r = await post("owner", "/api/v1/team/accounts", { email: "Dina@Team.test", displayName: "Dina Staff" });
    expect(r.statusCode).toBe(201);
    dina = j(r).id;
    const code1 = j(r).setupCode as string;
    expect(code(await post("owner", "/api/v1/team/accounts", { email: "dina@team.test", displayName: "Again" }))).toBe("rule.account_email_taken");
    const acc = j(await get("owner", "/api/v1/team")).accounts.find((a: any) => a.id === dina);
    expect(acc).toMatchObject({ email: "dina@team.test", hasPassword: false, status: "active", grants: [] });
    expect(acc.setupLinkUntil).toBeTruthy();

    // A newer link replaces the older one.
    const code2 = j(await post("owner", `/api/v1/team/${dina}/setup-link`, {})).setupCode as string;
    expect((await setup(code1, NEWPW)).statusCode).toBe(410);
    expect((await setup(code2, "short")).statusCode).toBe(422);
    expect((await setup(code2, NEWPW)).statusCode).toBe(200);
    expect((await setup(code2, NEWPW)).statusCode).toBe(410);
    const l = await login("dina@team.test", NEWPW);
    expect(l.statusCode).toBe(200);
    dinaTok = j(l).accessToken;
    // New accounts need two-factor (security audit A1): until it is set up nothing else opens, and only the owner can
    // hand out the one-time setup code (A2). The rest of this file is about access, so the factor is marked done here.
    expect(code(await as(dinaTok, "/api/v1/candidates"))).toBe("auth.mfa_enrollment_required");
    expect((await post("alice", `/api/v1/users/${dina}/mfa-enrollment`, {})).statusCode).toBe(403);
    expect(j(await post("owner", `/api/v1/users/${dina}/mfa-enrollment`, {})).enrollmentCode).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/);
    await admin.query("UPDATE users SET mfa_required = false WHERE id = $1", [dina]);
    dinaTok = j(await login("dina@team.test", NEWPW)).accessToken;
    expect(j(await get("owner", "/api/v1/team")).accounts.find((a: any) => a.id === dina).hasPassword).toBe(true);
  });

  it("the owner gives access per department and can withdraw it", async () => {
    d1 = (await admin.query("INSERT INTO departments (legal_entity_id, key, name) VALUES ($1,'italy','Italy desk') RETURNING id", [E1])).rows[0].id;
    d2 = (await admin.query("INSERT INTO departments (legal_entity_id, key, name) VALUES ($1,'albania','Albania desk') RETURNING id", [E1])).rows[0].id;
    const mk = async (n: string, dept: string) => j(await post("owner", "/api/v1/candidates", { legalEntityId: E1, givenNames: n, familyName: `Lika ${randomUUID().slice(0, 6)}`, departmentId: dept })).id as string;
    c1 = await mk("Marco", d1); c2 = await mk("Elira", d2);
    expect((await as(dinaTok, `/api/v1/candidates/${c1}`)).statusCode).toBe(404);

    expect(code(await post("owner", `/api/v1/team/${dina}/grants`, { permission: "*:*", scopeKind: "all" }))).toBe("validation.failed");
    expect(code(await post("owner", `/api/v1/team/${dina}/grants`, { permission: "permission:manage", scopeKind: "all" }))).toBe("rule.access_not_grantable");
    expect(code(await post("owner", `/api/v1/team/${dina}/grants`, { permission: "candidate:view", scopeKind: "department" }))).toBe("rule.access_scope");
    expect((await post("alice", `/api/v1/team/${dina}/grants`, { permission: "candidate:view", scopeKind: "all" })).statusCode).toBe(403);
    const g = await post("owner", `/api/v1/team/${dina}/grants`, { permission: "candidate:view", scopeKind: "department", scopeRef: d1 });
    expect(g.statusCode).toBe(201);
    await post("owner", `/api/v1/team/${dina}/grants`, { permission: "candidate:view", scopeKind: "department", scopeRef: d1 });
    const grants = j(g).accounts.find((a: any) => a.id === dina).grants;
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ permission: "candidate:view", scopeKind: "department", scopeName: "Italy desk" });
    const after = j(await get("owner", "/api/v1/team")).accounts.find((a: any) => a.id === dina).grants;
    expect(after).toHaveLength(1);

    expect((await as(dinaTok, `/api/v1/candidates/${c1}`)).statusCode).toBe(200);
    expect((await as(dinaTok, `/api/v1/candidates/${c2}`)).statusCode).toBe(404);

    expect((await post("owner", `/api/v1/team/grants/${grants[0].id}/revoke`, {})).statusCode).toBe(200);
    expect((await as(dinaTok, `/api/v1/candidates/${c1}`)).statusCode).toBe(404);
    const kept = (await admin.query("SELECT revoked_at, revoked_by, granted_by FROM scope_grants WHERE id = $1", [grants[0].id])).rows[0];
    expect(kept.revoked_at).toBeTruthy();
    expect(kept.revoked_by).toBe(ids.owner);
    expect(kept.granted_by).toBe(ids.owner);
  });

  it("an agency account works only on its agency's candidates and its sub-agencies'; what it adds stays in its agency", async () => {
    const ag = async (name: string, parent: string | null) => (await admin.query(
      "INSERT INTO agencies (legal_entity_id, name, country, creator_user_id, parent_agency_id) VALUES ($1,$2,'NP',$3,$4) RETURNING id", [E1, name, ids.owner, parent])).rows[0].id as string;
    const A = await ag("Everest Manpower", null);
    const B = await ag("Everest Sub-agent", A);
    const Z = await ag("Other Agency", null);
    const mk = async (n: string, agency: string | null) => {
      const id = j(await post("owner", "/api/v1/candidates", { legalEntityId: E1, givenNames: n, familyName: `Tamang ${randomUUID().slice(0, 6)}` })).id as string;
      if (agency) await admin.query("UPDATE candidates SET agency_id = $2 WHERE id = $1", [id, agency]);
      return id;
    };
    const cA = await mk("Bikash", A), cB = await mk("Sunil", B), cZ = await mk("Ramesh", Z), cX = await mk("Anil", null);

    const r = await post("owner", "/api/v1/team/accounts", { email: "agent@everest.test", displayName: "Everest desk", agencyId: A });
    expect(r.statusCode).toBe(201);
    expect((await setup(j(r).setupCode, NEWPW)).statusCode).toBe(200);
    await admin.query("UPDATE users SET mfa_required = false WHERE id = $1", [j(r).id]); // two-factor is covered above
    const tok = j(await login("agent@everest.test", NEWPW)).accessToken as string;
    expect(j(await as(tok, "/api/v1/me/agency")).agency).toMatchObject({ id: A, name: "Everest Manpower" });
    expect(j(await get("alice", "/api/v1/me/agency")).agency).toBeNull();

    expect((await as(tok, `/api/v1/candidates/${cA}`)).statusCode).toBe(200);
    expect((await as(tok, `/api/v1/candidates/${cB}`)).statusCode).toBe(200);
    expect((await as(tok, `/api/v1/candidates/${cZ}`)).statusCode).toBe(404);
    expect((await as(tok, `/api/v1/candidates/${cX}`)).statusCode).toBe(404);

    const mine = await as(tok, "/api/v1/candidates", "POST", { legalEntityId: E1, givenNames: "Prem", familyName: "Gurung" });
    expect(mine.statusCode).toBe(201);
    expect((await admin.query("SELECT agency_id FROM candidates WHERE id = $1", [j(mine).id])).rows[0].agency_id).toBe(A);
    expect((await as(tok, `/api/v1/candidates/${cA}/agency`, "POST", { agencyId: Z })).statusCode).toBeGreaterThanOrEqual(403);
    expect((await admin.query("SELECT agency_id FROM candidates WHERE id = $1", [cA])).rows[0].agency_id).toBe(A);
  });

  it("a disabled account cannot sign in", async () => {
    expect((await post("owner", `/api/v1/team/${dina}/status`, { active: false })).statusCode).toBe(200);
    expect((await login("dina@team.test", NEWPW)).statusCode).toBe(401);
    expect((await as(dinaTok, "/api/v1/candidates?legalEntityId=" + E1)).statusCode).toBe(401);
    await post("owner", `/api/v1/team/${dina}/status`, { active: true });
    expect((await login("dina@team.test", NEWPW)).statusCode).toBe(200);
  });
});
