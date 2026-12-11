import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Partner price rules and price agreements (blueprint §12, T05, T33, T34, T35).
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_prices";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: price rules", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // owner holds *:*; alice sees sale prices; carol sees cost and margin and may override; bob works applications without prices;
  // plain sees candidates but no application.
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), carol: randomUUID(), plain: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", bob: "", carol: "", plain: "" };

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
    for (const u of [ids.alice, ids.bob, ids.carol]) {
      for (const p of ["candidate:view", "candidate:create", "candidate:update"]) await grant(u, p, "created");
      for (const p of ["application:view", "application:create", "application:update"]) await grant(u, p, "all");
    }
    for (const u of [ids.bob, ids.carol]) await grant(u, "candidate:view", "all");
    await grant(ids.alice, "price:view_sale", "all");
    for (const p of ["price:view_cost", "price:view_margin", "price:override"]) await grant(ids.carol, p, "all");
    await grant(ids.plain, "candidate:create", "created");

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

  const patch = (who: Who, url: string, body: object) =>
    app.inject({ method: "PATCH", url, headers: h(who, { "idempotency-key": randomUUID() }), payload: body });
  const today = () => new Date().toISOString().slice(0, 10);

  // One agency, one employer with an offer, one candidate of Alice's who came through the agency, and an application.
  const fixture = async () => {
    const ag = (await admin.query("INSERT INTO agencies (legal_entity_id, name, country, creator_user_id) VALUES ($1,$2,'NP',$3) RETURNING id",
      [E1, `Agency ${randomUUID().slice(0, 6)}`, ids.owner])).rows[0].id as string;
    const emp = (await admin.query("INSERT INTO employers (legal_entity_id, name, creator_user_id) VALUES ($1,$2,$3) RETURNING id",
      [E1, `Employer ${randomUUID().slice(0, 6)}`, ids.owner])).rows[0].id as string;
    const job = (await admin.query("INSERT INTO jobs (legal_entity_id, employer_id, title, country, creator_user_id) VALUES ($1,$2,'Welder','DE',$3) RETURNING id",
      [E1, emp, ids.owner])).rows[0].id as string;
    const cand = j(await post("alice", "/api/v1/candidates", { legalEntityId: E1, givenNames: "Arta", familyName: `Kola ${randomUUID().slice(0, 4)}` })).id as string;
    await admin.query("UPDATE candidates SET agency_id = $1 WHERE id = $2", [ag, cand]);
    const appId = (await admin.query("INSERT INTO employer_applications (legal_entity_id, candidate_id, employer_id, position, submitted_by) VALUES ($1,$2,$3,'Welder',$4) RETURNING id",
      [E1, cand, emp, ids.alice])).rows[0].id as string;
    return { ag, emp, job, cand, appId };
  };
  const rule = (who: Who, body: object) => post(who, "/api/v1/price-rules", { legalEntityId: E1, ...body });
  const suggest = async (who: Who, appId: string, qs = "") => j(await get(who, `/api/v1/applications/${appId}/price${qs}`));
  const save = (who: Who, appId: string, body: object = {}) => post(who, `/api/v1/applications/${appId}/price`, body);

  it("only the owner manages price rules; staff see only the directions they are allowed", async () => {
    const f = await fixture();
    expect((await rule("alice", { partnerKind: "agency", partnerId: f.ag, amount: "1200", currency: "EUR" })).statusCode).toBe(403);
    const sale = await rule("owner", { partnerKind: "agency", partnerId: f.ag, amount: "1200.00", currency: "eur" });
    expect(sale.statusCode).toBe(201);
    expect(j(sale)).toMatchObject({ direction: "sale", amount: "1200.00", currency: "EUR", level: "default" });
    const cost = j(await rule("owner", { partnerKind: "employer", partnerId: f.emp, mode: "free", currency: "EUR" }));
    expect(cost).toMatchObject({ direction: "cost", mode: "free", amount: null });
    // An agency is never Free (only an employer can be); an offer of another employer is refused.
    expect((await rule("owner", { partnerKind: "agency", partnerId: f.ag, mode: "free", currency: "EUR" })).statusCode).toBe(422);
    const other = await fixture();
    const wrongJob = await rule("owner", { partnerKind: "employer", partnerId: f.emp, amount: "10", currency: "EUR", jobId: other.job });
    expect(j(wrongJob).error.code).toBe("rule.price_job");
    const seen = (who: Who) => get(who, `/api/v1/price-rules?status=all`).then((r) => j(r).items.map((x: any) => x.id));
    expect(await seen("alice")).toContain(j(sale).id);
    expect(await seen("alice")).not.toContain(cost.id);
    expect(await seen("carol")).toContain(cost.id);
    expect(await seen("carol")).not.toContain(j(sale).id);
    expect(await seen("bob")).toEqual([]);
  });

  it("chooses the offer price, then the most specific rule, then the default; a tie is a conflict, never a guess (T33, T34)", async () => {
    const f = await fixture();
    await rule("owner", { partnerKind: "agency", partnerId: f.ag, amount: "1200", currency: "EUR" });
    expect((await suggest("owner", f.appId)).suggestion.sale).toMatchObject({ state: "found", amount: 1200 });
    const de = j(await rule("owner", { partnerKind: "agency", partnerId: f.ag, amount: "1300", currency: "EUR", destinationCountry: "DE" }));
    expect((await suggest("owner", f.appId, "?country=DE")).suggestion.sale.amount).toBe(1300);
    expect((await suggest("owner", f.appId, "?country=IT")).suggestion.sale.amount).toBe(1200);
    // The offer comes first, and the offer's country is used when none is given.
    await rule("owner", { partnerKind: "agency", partnerId: f.ag, amount: "1500", currency: "EUR", jobId: f.job });
    expect((await suggest("owner", f.appId, `?jobId=${f.job}`)).suggestion).toMatchObject({ sale: { amount: 1500 }, context: { country: "DE" } });
    // Two rules at the same level (country DE, profession Welder) tie: no price is picked and saving is refused.
    const welder = j(await rule("owner", { partnerKind: "agency", partnerId: f.ag, amount: "1400", currency: "EUR", profession: "welder" }));
    const s = (await suggest("owner", f.appId, "?country=DE")).suggestion.sale;
    expect(s.state).toBe("conflict");
    expect(s.amount).toBeNull();
    expect(s.conflictRuleIds.sort()).toEqual([de.id, welder.id].sort());
    const refused = await save("alice", f.appId, { country: "DE" });
    expect(refused.statusCode).toBe(409);
    expect(j(refused).error.code).toBe("rule.price_conflict");
    // Ending one rule resolves the tie.
    expect((await patch("owner", `/api/v1/price-rules/${welder.id}`, { version: welder.version, status: "inactive", reason: "duplicate" })).statusCode).toBe(200);
    expect((await suggest("owner", f.appId, "?country=DE")).suggestion.sale).toMatchObject({ state: "found", amount: 1300 });
    // Missing employer setup is unset, never Free or zero.
    expect((await suggest("owner", f.appId)).suggestion.cost).toMatchObject({ state: "none", amount: null });
    // A rule outside its dates does not apply.
    await rule("owner", { partnerKind: "employer", partnerId: f.emp, amount: "300", currency: "EUR", validFrom: "2099-01-01" });
    expect((await suggest("owner", f.appId)).suggestion.cost.state).toBe("none");
  });

  it("never sends amounts a user may not see, in the suggestion or the saved agreement (T05)", async () => {
    const f = await fixture();
    await rule("owner", { partnerKind: "agency", partnerId: f.ag, amount: "1234.50", currency: "EUR" });
    await rule("owner", { partnerKind: "employer", partnerId: f.emp, amount: "321.75", currency: "EUR" });
    // Bob works on the application but holds no price permission: he can still save the price the rules give.
    const r = await get("bob", `/api/v1/applications/${f.appId}/price`);
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toMatch(/1234|321/);
    expect(j(r).suggestion).toMatchObject({ sale: { state: "found", visible: false }, cost: { state: "found", visible: false } });
    const saved = await save("bob", f.appId);
    expect(saved.statusCode).toBe(201);
    expect(saved.body).not.toMatch(/1234|321/);
    expect(j(saved).agreements[0]).toMatchObject({ sale: { state: "priced", amount: null }, cost: { state: "set", amount: null }, margin: { state: "hidden", amount: null } });
    // Alice sees the sale only; Carol sees the cost and the margin; the owner sees all three.
    const alice = (await suggest("alice", f.appId)).agreements[0];
    expect(alice).toMatchObject({ sale: { amount: "1234.50" }, cost: { amount: null, state: "set" }, margin: { state: "hidden" } });
    const carol = (await suggest("carol", f.appId)).agreements[0];
    expect(carol).toMatchObject({ sale: { amount: null }, cost: { state: "paid", amount: "321.75" }, margin: { state: "ok", amount: "912.75" } });
    // Someone who cannot see the candidate cannot reach its prices at all.
    expect((await get("plain", `/api/v1/applications/${f.appId}/price`)).statusCode).toBe(404);
  });

  it("a saved agreement keeps its price when the rule changes; re-pricing is the owner's settlement with a reason (T35)", async () => {
    const f = await fixture();
    const sale = j(await rule("owner", { partnerKind: "agency", partnerId: f.ag, amount: "1200", currency: "EUR" }));
    await rule("owner", { partnerKind: "employer", partnerId: f.emp, mode: "free", currency: "EUR" });
    expect((await save("alice", f.appId)).statusCode).toBe(201);
    const changed = await patch("owner", `/api/v1/price-rules/${sale.id}`, { version: sale.version, amount: "1250", reason: "new contract" });
    expect(j(changed).amount).toBe("1250.00");
    const hist = j(await get("owner", `/api/v1/price-rules/${sale.id}/history`)).items;
    expect(hist[0]).toMatchObject({ kind: "changed", reason: "new contract", detail: { from: { amount: 1200 }, to: { amount: 1250 } } });
    let list = (await suggest("owner", f.appId)).agreements;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ current: true, sale: { amount: "1200.00" }, cost: { state: "free", amount: null }, margin: { state: "ok", amount: "1200.00" } });
    // Staff cannot price it again; the owner can, only with a reason, and the old agreement stays in the history.
    expect(j(await save("alice", f.appId)).error.code).toBe("rule.price_already_saved");
    expect(j(await save("owner", f.appId)).error.code).toBe("rule.price_reason");
    expect((await save("owner", f.appId, { reason: "apply the new contract" })).statusCode).toBe(201);
    list = (await suggest("owner", f.appId)).agreements;
    expect(list.map((a: any) => [a.current, a.sale.amount])).toEqual([[true, "1250.00"], [false, "1200.00"]]);
  });

  it("an override needs its own permission and a reason; mixed currencies show no margin", async () => {
    const f = await fixture();
    await rule("owner", { partnerKind: "agency", partnerId: f.ag, amount: "1200", currency: "EUR" });
    const body = { costOverride: { mode: "paid", amount: "300", currency: "ALL" }, reason: "special deal" };
    expect((await save("alice", f.appId, body)).statusCode).toBe(403);
    expect(j(await save("carol", f.appId, { costOverride: body.costOverride })).error.code).toBe("rule.price_reason");
    expect((await save("carol", f.appId, body)).statusCode).toBe(201);
    const a = (await suggest("owner", f.appId)).agreements[0];
    expect(a).toMatchObject({ cost: { state: "paid", amount: "300.00", currency: "ALL", overridden: true }, reason: "special deal",
                              margin: { state: "currency_mismatch", amount: null } });
    // A file without an agency has no sale side at all.
    const g = await fixture();
    await admin.query("UPDATE candidates SET agency_id = NULL WHERE id = $1", [g.cand]);
    expect((await suggest("owner", g.appId)).suggestion.sale.state).toBe("none");
    expect((await save("owner", g.appId)).statusCode).toBe(201);
    expect((await suggest("owner", g.appId)).agreements[0]).toMatchObject({ sale: { state: "none" }, cost: { state: "unset" }, margin: { state: "incomplete" } });
  });

  it("the app role cannot write rules or agreements directly, nor read agreements", async () => {
    const f = await fixture();
    await rule("owner", { partnerKind: "employer", partnerId: f.emp, amount: "50", currency: "EUR" });
    const c = await appPool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.actor_id', $1, true)", [ids.owner]);
      await expect(c.query("INSERT INTO price_rules (legal_entity_id, partner_kind, employer_id, mode, amount, currency, valid_from, created_by) VALUES ($1,'employer',$2,'priced',1,'EUR',current_date,$3)",
        [E1, f.emp, ids.owner])).rejects.toThrow(/permission denied/);
      await c.query("ROLLBACK"); await c.query("BEGIN");
      await c.query("SELECT set_config('app.actor_id', $1, true)", [ids.owner]);
      await expect(c.query("UPDATE price_rules SET amount = 0")).rejects.toThrow(/permission denied/);
      await c.query("ROLLBACK"); await c.query("BEGIN");
      await c.query("SELECT set_config('app.actor_id', $1, true)", [ids.owner]);
      await expect(c.query("SELECT * FROM price_agreements")).rejects.toThrow(/permission denied/);
      await c.query("ROLLBACK");
    } finally { c.release(); }
  });
});
