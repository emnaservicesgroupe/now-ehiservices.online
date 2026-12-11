import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Sub-agencies and agency deals (item 4). Setup shared with services.test.ts.
// Owner price list per country and service, and service requests with a locked price (Mohamed's §15 and the
// Work Inside Albania pricing rule): staff never set a price, money waiting for confirmation is shown apart from
// confirmed money, remaining = agreed price - confirmed payments, and "Paid in Full" at 0.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_agency_deals";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: sub-agencies and agency deals", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // alice = staff (adds requests, records money); bob = accountant (confirms money); carol only reads candidates.
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), carol: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", bob: "", carol: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object, key: string = randomUUID()) =>
    app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": key }), payload: body });
  const patch = (who: Who, url: string, body: object) => app.inject({ method: "PATCH", url, headers: h(who), payload: body });
  const get = (who: Who, url: string) => app.inject({ url, headers: h(who) });
  const code = (r: { body: string }) => j(r).error?.code;

  const acc: Record<string, string> = {};
  let agency = "";
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const monthEnd = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);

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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, `${k}@agd.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u, p]);
    await grant(ids.owner, "*:*");
    for (const p of ["candidate:view", "candidate:update", "candidate:create", "ledger:create", "ledger:view"]) await grant(ids.alice, p);
    for (const p of ["agency:view", "agency:create", "agency:update"]) await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'assigned')", [ids.alice, p]);
    for (const p of ["candidate:view", "ledger:view", "ledger:post", "price:manage"]) await grant(ids.bob, p); // price:manage is owner-only
    await grant(ids.carol, "candidate:view");
    agency = (await admin.query("INSERT INTO agencies (legal_entity_id, name, country, creator_user_id) VALUES ($1,'Agency S','NP',$2) RETURNING id",
      [E1, ids.owner])).rows[0].id;

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@agd.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
    const mk = async (c: string, name: string, kind: string) =>
      j(await post("owner", "/api/v1/ledger/accounts", { legalEntityId: E1, code: c, name, kind })).id as string;
    acc.cash = await mk("1000", "Cash box Tirana", "asset");
    acc.receivable = await mk("1100", "Receivables", "asset");
    acc.payable = await mk("2000", "Payables", "liability");
    acc.income = await mk("4000", "Service fees", "income");
    expect((await post("owner", "/api/v1/ledger/periods", { legalEntityId: E1, startsOn: `${month}-01`, endsOn: monthEnd })).statusCode).toBe(201);
    expect((await app.inject({ method: "PUT", url: "/api/v1/finance/settings", headers: h("owner", { "idempotency-key": randomUUID() }),
      payload: { legalEntityId: E1, receivableAccountId: acc.receivable, payableAccountId: acc.payable } })).statusCode).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  const candidate = async () =>
    j(await post("owner", "/api/v1/candidates", { legalEntityId: E1, givenNames: "Arben", familyName: `Hoxha ${randomUUID().slice(0, 6)}` })).id as string;
  const service = async (name: string, kind = "employment", c = "AL") => {
    const r = await post("owner", "/api/v1/services", { legalEntityId: E1, country: c, kind, name });
    expect(r.statusCode).toBe(201);
    return j(r).id as string;
  };
  const byName = async (name: string, c = "AL") =>
    j(await get("owner", `/api/v1/services?legalEntityId=${E1}&country=${c}`)).items.find((x: any) => x.name === name).id as string;
  const advance = (amount: string, extra: object = {}) => ({ amount, method: "cash", cashAccountId: acc.cash, ...extra });
  const confirm = async (who: Who, paymentId: string) => {
    const v = j(await get("owner", `/api/v1/finance/payments/${paymentId}`)).version;
    return post(who, `/api/v1/finance/payments/${paymentId}/action`, { version: v, action: "confirm" });
  };

  const link = (who: Who, c: string, a: string) => post(who, `/api/v1/candidates/${c}/agency`, { agencyId: a });
  const mkAgency = async (who: Who, name: string, parentAgencyId?: string) => {
    const r = await post(who, "/api/v1/agencies", { legalEntityId: E1, name, country: "NP", phone: "+977 1 400 0000", email: `${randomUUID().slice(0, 6)}@ag.test`, ...(parentAgencyId ? { parentAgencyId } : {}) });
    expect(r.statusCode).toBe(201);
    const a = j(r);
    const act = await patch(who, `/api/v1/agencies/${a.id}`, { version: a.version, status: "active" });
    expect(act.statusCode).toBe(200);
    return j(act) as { id: string; version: number; parent: { id: string } | null; owner: { id: string } | null };
  };

  it("staff open sub-agencies under themselves; one level only; moving a sub-agency is the owner's", async () => {
    const main = await mkAgency("alice", "Main Agency");
    const sub = await mkAgency("alice", "Sub Agent Pokhara", main.id);
    expect(sub.parent?.id).toBe(main.id);
    expect(sub.owner?.id).toBe(ids.alice);
    expect(j(await get("alice", `/api/v1/agencies/${main.id}`)).subAgencyCount).toBe(1);
    expect(j(await get("alice", `/api/v1/agencies?parent=${main.id}`)).items.map((x: any) => x.id)).toEqual([sub.id]);
    // A sub-agency cannot have its own sub-agency.
    expect(code(await post("alice", "/api/v1/agencies", { legalEntityId: E1, name: "Too Deep", country: "NP", parentAgencyId: sub.id }))).toBe("rule.agency_parent");
    const other = await mkAgency("alice", "Other Main");
    expect((await post("alice", `/api/v1/agencies/${sub.id}/parent`, { parentAgencyId: other.id, reason: "moved" })).statusCode).toBe(403);
    expect(code(await post("owner", `/api/v1/agencies/${sub.id}/parent`, { parentAgencyId: other.id }))).toBe("rule.agency_reason");
    expect(j(await post("owner", `/api/v1/agencies/${sub.id}/parent`, { parentAgencyId: other.id, reason: "They work with Other now" })).parent.id).toBe(other.id);
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.actor_id', $1, true)", [ids.owner]);
      await expect(db.query("UPDATE agencies SET parent_agency_id = NULL WHERE id = $1", [sub.id])).rejects.toThrow();
    } finally { await db.query("ROLLBACK"); db.release(); }
  });

  it("the owner sets the agency deal; the candidate keeps it with a full-payment date; balance comes from confirmed agency money", async () => {
    const ag = await mkAgency("alice", "Deal Agency");
    expect((await post("alice", `/api/v1/agencies/${ag.id}/deals`, { buyPrice: "800", currency: "EUR" })).statusCode).toBe(403);
    const d = await post("owner", `/api/v1/agencies/${ag.id}/deals`, { buyPrice: "500", sellPrice: "900", currency: "eur", advance: "200", fullPaymentDays: 20 });
    expect(d.statusCode).toBe(201);
    expect(j(d).items[0]).toMatchObject({ buyPrice: "500.00", sellPrice: "900.00", advance: "200.00", fullPaymentDays: 20 });
    expect(code(await post("owner", `/api/v1/agencies/${ag.id}/deals`, { buyPrice: "600", currency: "EUR" }))).toBe("rule.agency_deal_overlap");
    expect((await get("carol", `/api/v1/agencies/${ag.id}/deals`)).statusCode).toBe(404);

    const c = await candidate();
    expect(j(await get("owner", `/api/v1/candidates/${c}/agency-terms`)).terms).toBeNull();
    expect((await link("alice", c, ag.id)).statusCode).toBe(200);
    const due = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
    const t = j(await get("owner", `/api/v1/candidates/${c}/agency-terms`)).terms;
    expect(t).toMatchObject({ state: "set", buyPrice: "500.00", sellPrice: "900.00", advance: "200.00", currency: "EUR", paid: "0.00", balance: "500.00", fullPaymentDue: due, overdue: false, paidInFull: false });
    // Carol sees the date, never the amounts.
    expect(j(await get("carol", `/api/v1/candidates/${c}/agency-terms`)).terms).toMatchObject({ state: "hidden", buyPrice: null, fullPaymentDue: due });

    // Agency money on an agency-paid request: pending does not count, confirmed does.
    const s = await service(`Agency service ${randomUUID().slice(0, 4)}`);
    await post("owner", `/api/v1/services/${s}/prices`, { candidatePrice: "500", agencyPrice: "500", currency: "EUR" });
    const o = j(await post("alice", `/api/v1/candidates/${c}/service-orders`, { serviceId: s, payer: "agency", advance: advance("200") }));
    expect(j(await get("owner", `/api/v1/candidates/${c}/agency-terms`)).terms.balance).toBe("500.00");
    expect((await confirm("bob", o.payments[0].id)).statusCode).toBe(200);
    expect(j(await get("owner", `/api/v1/candidates/${c}/agency-terms`)).terms).toMatchObject({ paid: "200.00", balance: "300.00" });

    // Staff move the date with a reason; a past date with money open is overdue. Amounts are the owner's.
    const past = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    expect(code(await post("alice", `/api/v1/candidates/${c}/agency-terms/due`, { fullPaymentDue: past, reason: "x" }))).toBe("validation.failed");
    const moved = j(await post("alice", `/api/v1/candidates/${c}/agency-terms/due`, { fullPaymentDue: past, reason: "Agency asked for time" })).terms;
    expect(moved).toMatchObject({ fullPaymentDue: past, overdue: true });
    expect((await post("alice", `/api/v1/candidates/${c}/agency-terms`, { buyPrice: "450", currency: "EUR", reason: "discount" })).statusCode).toBe(403);
    const fixed = j(await post("owner", `/api/v1/candidates/${c}/agency-terms`, { buyPrice: "200", currency: "EUR", reason: "Discount agreed" })).terms;
    expect(fixed).toMatchObject({ buyPrice: "200.00", balance: "0.00", paidInFull: true, overdue: false, fullPaymentDue: past, reason: "Discount agreed" });
    const db = await appPool.connect();
    try {
      await expect(db.query("SELECT * FROM agency_deals")).rejects.toThrow(/permission denied/);
      await expect(db.query("DELETE FROM candidate_agency_terms")).rejects.toThrow(/permission denied/);
    } finally { db.release(); }
  });

  it("an agency with no deal leaves the terms unset until the owner sets them", async () => {
    const ag = await mkAgency("alice", "No Deal Agency");
    const c = await candidate();
    await link("alice", c, ag.id);
    expect(j(await get("owner", `/api/v1/candidates/${c}/agency-terms`)).terms).toMatchObject({ state: "unset", fullPaymentDue: null });
    expect(code(await post("owner", `/api/v1/candidates/${await candidate()}/agency-terms`, { buyPrice: "1", currency: "EUR", reason: "no agency" }))).toBe("rule.terms_no_agency");
  });
});
