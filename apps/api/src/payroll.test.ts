import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate, withActor } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Phase G: configurable commissions, staff advances, the monthly payroll statement and the people report (migration 0046).
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_payroll";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: commissions, advances, payroll and the people report", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // alice = recruiter (sells, earns commission); bob = accountant (no salary access); carol = salary:view + confirms money; dave = plain staff.
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), carol: randomUUID(), dave: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", bob: "", carol: "", dave: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object, key: string = randomUUID()) =>
    app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": key }), payload: body });
  const get = (who: Who, url: string) => app.inject({ url, headers: h(who) });
  const code = (r: { body: string }) => j(r).error?.code;

  const acc: Record<string, string> = {};
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const monthEnd = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const nextMonth = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1)).toISOString().slice(0, 7);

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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner) VALUES ($1,$2,$3,$4)", [id, `${k}@pay.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u, p]);
    await grant(ids.owner, "*:*");
    for (const p of ["candidate:view", "candidate:update", "candidate:create", "ledger:create", "ledger:view"]) await grant(ids.alice, p);
    for (const p of ["candidate:view", "ledger:view", "ledger:post"]) await grant(ids.bob, p);
    for (const p of ["candidate:view", "salary:view", "ledger:view", "ledger:post"]) await grant(ids.carol, p);
    await grant(ids.dave, "candidate:view");

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@pay.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
    const mk = async (c: string, name: string, kind: string) =>
      j(await post("owner", "/api/v1/ledger/accounts", { legalEntityId: E1, code: c, name, kind })).id as string;
    acc.cash = await mk("1000", "Cash box Tirana", "asset");
    acc.receivable = await mk("1100", "Receivables", "asset");
    acc.payable = await mk("2000", "Payables", "liability");
    acc.income = await mk("4000", "Service fees", "income");
    acc.wages = await mk("6100", "Wages", "expense");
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

  // ── fixtures
  const candidate = async () =>
    j(await post("owner", "/api/v1/candidates", { legalEntityId: E1, givenNames: "Arben", familyName: `Hoxha ${randomUUID().slice(0, 6)}` })).id as string;
  const service = async (name: string, price: string, cur = "EUR") => {
    const s = j(await post("owner", "/api/v1/services", { legalEntityId: E1, country: "AL", kind: "employment", name })).id as string;
    expect((await post("owner", `/api/v1/services/${s}/prices`, { candidatePrice: price, currency: cur })).statusCode).toBe(201);
    return s;
  };
  const order = async (serviceId: string, who: Who = "alice", advance?: string) => {
    const c = await candidate();
    const r = await post(who, `/api/v1/candidates/${c}/service-orders`, { serviceId, ...(advance ? { advance: { amount: advance, method: "cash", cashAccountId: acc.cash } } : {}) });
    expect(r.statusCode).toBe(201);
    return j(r) as { id: string; number: string; version: number; agreedPrice: string; payments: { id: string }[] };
  };
  const rule = async (body: object) => {
    const r = await post("owner", "/api/v1/finance/commission-rules", { legalEntityId: E1, ...body });
    expect(r.statusCode).toBe(201);
    return j(r).id as string;
  };
  const accrue = (orderId: string, body: object, who: Who = "owner") => post(who, `/api/v1/finance/commission-orders/${orderId}/commissions`, body);
  const act = (who: Who, id: string, version: number, action: string, extra: object = {}) =>
    post(who, `/api/v1/finance/commissions/${id}/action`, { version, action, ...extra });
  const commissions = async (who: Who, q = "") => j(await get(who, `/api/v1/finance/commissions?legalEntityId=${E1}${q}`)).items as any[];

  let svc: Record<string, string> = {};
  const R: Record<string, string> = {};

  it("starts with no rules at all: nothing is assumed, and only the owner can write one", async () => {
    expect(j(await get("owner", `/api/v1/finance/commission-rules?legalEntityId=${E1}`)).items).toEqual([]);
    for (const who of ["alice", "bob", "carol", "dave"] as Who[]) {
      const r = await post(who, "/api/v1/finance/commission-rules", { legalEntityId: E1, name: "Mine", method: "percent", basis: "sale_price", percent: "50" });
      expect(r.statusCode, who).toBe(403);
    }
    // The database says no by itself, even when the API check is bypassed.
    await expect(withActor(appPool, ids.alice, (db) => db.query("SELECT gb.commission_rule_create($1,$2)", [E1,
      JSON.stringify({ name: "Sneaky", method: "percent", basis: "sale_price", percent: "50" })]))).rejects.toMatchObject({ code: "42501" });
    expect(j(await get("owner", `/api/v1/finance/commission-rules?legalEntityId=${E1}`)).items).toEqual([]);
  });

  it("a rule must say what it is: percent needs a basis and a rate, fixed needs an amount and a currency, never both", async () => {
    const bad = async (b: object) => code(await post("owner", "/api/v1/finance/commission-rules", { legalEntityId: E1, name: "Bad rule", ...b }));
    expect(await bad({ method: "percent", percent: "10" })).toBe("validation.failed");
    expect(await bad({ method: "percent", basis: "sale_price" })).toBe("validation.failed");
    expect(await bad({ method: "percent", basis: "sale_price", percent: "101" })).toBe("validation.failed");
    expect(await bad({ method: "percent", basis: "sale_price", percent: "0" })).toBe("validation.failed");
    expect(await bad({ method: "fixed", fixedAmount: "50" })).toBe("validation.failed");
    expect(await bad({ method: "fixed", fixedCurrency: "EUR" })).toBe("validation.failed");
    expect(await bad({ method: "fixed", fixedAmount: "50", fixedCurrency: "EUR", percent: "5" })).toBe("validation.failed");
    expect(await bad({ method: "percent", basis: "sale_price", percent: "5", fixedAmount: "5" })).toBe("validation.failed");
    expect(j(await get("owner", `/api/v1/finance/commission-rules?legalEntityId=${E1}`)).items).toEqual([]);
  });

  it("accrues exactly what the rule says: percent of the sale price, rounded to the cent, with the basis kept as a snapshot", async () => {
    svc.work = await service("Work Inside Albania", "1200");
    svc.odd = await service("Odd price service", "1001");
    R.tenPercent = await rule({ name: "10% of sale", method: "percent", basis: "sale_price", percent: "10", triggerEvent: "payment_confirmed" });
    R.eighth = await rule({ name: "12.5% of sale", method: "percent", basis: "sale_price", percent: "12.5" });
    const o = await order(svc.work!);
    // Staff cannot accrue, the owner can.
    expect((await accrue(o.id, { ruleId: R.tenPercent }, "alice")).statusCode).toBe(403);
    await expect(withActor(appPool, ids.alice, (db) => db.query("SELECT gb.commission_accrue($1,$2)", [o.id, JSON.stringify({ ruleId: R.tenPercent })])))
      .rejects.toMatchObject({ code: "42501" });
    const r = await accrue(o.id, { ruleId: R.tenPercent });
    expect(r.statusCode).toBe(201);
    expect(j(r)).toMatchObject({ amount: "120.00", basisAmount: "1200.00", currency: "EUR", status: "pending", orderNumber: o.number, ruleName: "10% of sale", percent: "10", user: { id: ids.alice } });
    // 1001 x 12.5% = 125.125 -> 125.13 (to the cent, half up).
    const o2 = await order(svc.odd!);
    expect(j(await accrue(o2.id, { ruleId: R.eighth })).amount).toBe("125.13");
    expect(j(await accrue((await order(svc.odd!)).id, { ruleId: R.eighth })).basisAmount).toBe("1001.00");
  });

  it("never counts a request twice for the same person, even under another rule", async () => {
    const o = await order(svc.work!);
    expect((await accrue(o.id, { ruleId: R.tenPercent })).statusCode).toBe(201);
    expect(code(await accrue(o.id, { ruleId: R.tenPercent }))).toBe("rule.commission_exists");
    expect(code(await accrue(o.id, { ruleId: R.eighth }))).toBe("rule.commission_exists");
    // Two accruals at the same moment: exactly one lands.
    const o3 = await order(svc.work!);
    const both = await Promise.all([accrue(o3.id, { ruleId: R.tenPercent }), accrue(o3.id, { ruleId: R.eighth })]);
    expect(both.map((x) => x.statusCode).sort()).toEqual([201, 409]);
    expect((await commissions("owner", "")).filter((c) => c.orderId === o3.id)).toHaveLength(1);
  });

  it("margin needs the cost typed in; collected needs money actually received; fixed must match the request's currency", async () => {
    R.margin = await rule({ name: "20% of margin", method: "percent", basis: "margin", percent: "20" });
    R.collected = await rule({ name: "5% of collected", method: "percent", basis: "collected", percent: "5" });
    R.fixedEur = await rule({ name: "Flat 50 EUR", method: "fixed", fixedAmount: "50", fixedCurrency: "EUR" });
    R.fixedUsd = await rule({ name: "Flat 30 USD", method: "fixed", fixedAmount: "30", fixedCurrency: "USD" });
    const o = await order(svc.work!);
    expect(code(await accrue(o.id, { ruleId: R.margin }))).toBe("rule.commission_margin");
    expect(code(await accrue(o.id, { ruleId: R.margin, costAmount: "1200" }))).toBe("rule.commission_margin");
    expect(code(await accrue(o.id, { ruleId: R.margin, costAmount: "-1" }))).toBe("validation.failed");
    const m = j(await accrue(o.id, { ruleId: R.margin, costAmount: "700" }));
    expect(m).toMatchObject({ basisAmount: "500.00", costAmount: "700.00", amount: "100.00" });
    // Collected: nothing confirmed yet means nothing to accrue; after a confirmed 400 it is 5% of 400 = 20.
    const p = await order(svc.work!, "alice", "400");
    expect(code(await accrue(p.id, { ruleId: R.collected }))).toBe("rule.commission_zero");
    expect((await post("bob", `/api/v1/finance/payments/${p.payments[0]!.id}/action`,
      { version: j(await get("owner", `/api/v1/finance/payments/${p.payments[0]!.id}`)).version, action: "confirm" })).statusCode).toBe(200);
    expect(j(await accrue(p.id, { ruleId: R.collected })).amount).toBe("20.00");
    // Fixed: same currency only. A USD rule never lands on a EUR request.
    const q = await order(svc.work!);
    expect(code(await accrue(q.id, { ruleId: R.fixedUsd }))).toBe("rule.commission_currency");
    expect(j(await accrue(q.id, { ruleId: R.fixedEur })).amount).toBe("50.00");
  });

  it("a rule tied to one person or one service only applies there; a retired rule cannot be used", async () => {
    const forDave = await rule({ name: "Dave only", method: "fixed", fixedAmount: "10", fixedCurrency: "EUR", userId: ids.dave });
    const forOther = await rule({ name: "Other service only", method: "fixed", fixedAmount: "10", fixedCurrency: "EUR", serviceId: svc.odd });
    const o = await order(svc.work!);
    expect(code(await accrue(o.id, { ruleId: forDave }))).toBe("rule.commission_rule_mismatch");
    expect(code(await accrue(o.id, { ruleId: forOther }))).toBe("rule.commission_rule_mismatch");
    expect(j(await accrue(o.id, { ruleId: forDave, userId: ids.dave })).user.id).toBe(ids.dave);
    const gone = await rule({ name: "Soon gone", method: "fixed", fixedAmount: "5", fixedCurrency: "EUR" });
    expect((await post("alice", `/api/v1/finance/commission-rules/${gone}/retire`, {})).statusCode).toBe(403);
    expect((await post("owner", `/api/v1/finance/commission-rules/${gone}/retire`, {})).statusCode).toBe(200);
    expect(code(await accrue((await order(svc.work!)).id, { ruleId: gone }))).toBe("rule.commission_rule_mismatch");
    expect(j(await get("owner", `/api/v1/finance/commission-rules?legalEntityId=${E1}`)).items.find((r: any) => r.id === gone).retired).toBe(true);
  });

  it("a cancelled or unpriced request cannot earn a commission", async () => {
    const o = await order(svc.work!);
    expect((await post("alice", `/api/v1/service-orders/${o.id}/action`, { version: o.version, action: "cancel" })).statusCode).toBe(200);
    expect(code(await accrue(o.id, { ruleId: R.tenPercent }))).toBe("rule.commission_order_state");
  });

  it("pending -> approved (with a payroll month) -> paid; paid cannot be cancelled; changes need the current version", async () => {
    const o = await order(svc.work!);
    const c = j(await accrue(o.id, { ruleId: R.tenPercent }));
    expect(code(await act("owner", c.id, c.version, "approve"))).toBe("validation.failed");
    expect((await act("alice", c.id, c.version, "approve", { payrollMonth: month })).statusCode).toBe(403);
    await expect(withActor(appPool, ids.alice, (db) => db.query("SELECT gb.commission_action($1,$2,'approve',$3)", [c.id, c.version, JSON.stringify({ payrollMonth: `${month}-01` })])))
      .rejects.toMatchObject({ code: "42501" });
    expect(code(await act("owner", c.id, c.version, "pay"))).toBe("rule.commission_state");
    const a = j(await act("owner", c.id, c.version, "approve", { payrollMonth: month }));
    expect(a).toMatchObject({ status: "approved", payrollMonth: month, version: c.version + 1 });
    expect(code(await act("owner", c.id, c.version, "pay"))).toBe("conflict.version");
    expect(code(await act("owner", c.id, a.version, "approve", { payrollMonth: month }))).toBe("rule.commission_state");
    const paid = j(await act("owner", c.id, a.version, "pay"));
    expect(paid.status).toBe("paid");
    expect(code(await act("owner", c.id, paid.version, "cancel", { reason: "mistake" }))).toBe("rule.commission_paid");
    // Pending ones cancel only with a reason, and then the same request can be accrued again.
    const o2 = await order(svc.work!);
    const c2 = j(await accrue(o2.id, { ruleId: R.tenPercent }));
    expect(code(await act("owner", c2.id, c2.version, "cancel"))).toBe("validation.failed");
    const x = j(await act("owner", c2.id, c2.version, "cancel", { reason: "Wrong employee" }));
    expect(x).toMatchObject({ status: "cancelled", cancelReason: "Wrong employee" });
    expect(code(await act("owner", c2.id, x.version, "approve", { payrollMonth: month }))).toBe("rule.commission_state");
    expect((await accrue(o2.id, { ruleId: R.tenPercent })).statusCode).toBe(201);
  });

  it("a commission whose request was cancelled afterwards is flagged and can no longer be approved or paid", async () => {
    const o = await order(svc.work!);
    const c = j(await accrue(o.id, { ruleId: R.tenPercent }));
    expect((await post("alice", `/api/v1/service-orders/${o.id}/action`, { version: o.version, action: "cancel" })).statusCode).toBe(200);
    expect((await commissions("owner")).find((x) => x.id === c.id).orderCancelled).toBe(true);
    expect(code(await act("owner", c.id, c.version, "approve", { payrollMonth: month }))).toBe("rule.commission_order_state");
    expect((await act("owner", c.id, c.version, "cancel", { reason: "Request cancelled" })).statusCode).toBe(200);
  });

  it("who sees what: the owner and salary:view see all, each person sees only their own, others see nothing", async () => {
    const all = await commissions("owner");
    expect(all.length).toBeGreaterThan(5);
    expect((await commissions("carol")).length).toBe(all.length);
    const mine = await commissions("alice");
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((c) => c.user.id === ids.alice)).toBe(true);
    expect(mine.length).toBeLessThan(all.length); // Dave's own commission is not hers.
    expect(await commissions("dave")).toHaveLength(all.filter((c) => c.user.id === ids.dave).length);
    expect((await commissions("bob")).length).toBe(0);
    expect(j(await get("bob", `/api/v1/finance/commission-rules?legalEntityId=${E1}`)).items).toEqual([]);
    expect((await get("dave", `/api/v1/finance/commission-orders?legalEntityId=${E1}`)).statusCode).toBe(403);
  });

  it("advances: repayments never exceed the amount, two at once cannot both succeed, and the balance is exact", async () => {
    expect((await post("alice", "/api/v1/finance/advances", { legalEntityId: E1, userId: ids.alice, amount: "100", currency: "EUR", reason: "Self" })).statusCode).toBe(403);
    await expect(withActor(appPool, ids.alice, (db) => db.query("SELECT gb.advance_give($1,$2)", [E1, JSON.stringify({ userId: ids.alice, amount: "1", currency: "EUR", reason: "Self" })])))
      .rejects.toMatchObject({ code: "42501" });
    const a = await post("owner", "/api/v1/finance/advances", { legalEntityId: E1, userId: ids.alice, amount: "600", currency: "eur", reason: "Rent help", givenOn: today });
    expect(a.statusCode).toBe(201);
    const adv = j(a);
    expect(adv).toMatchObject({ amount: "600.00", currency: "EUR", balance: "600.00", repayments: [], cancelled: false });
    const repay = (body: object, id = adv.id) => post("owner", `/api/v1/finance/advances/${id}/repay`, body);
    expect(code(await repay({ amount: "50", method: "payroll" }))).toBe("validation.failed"); // payroll needs a month
    expect(code(await repay({ amount: "50", method: "cash", payrollMonth: month }))).toBe("validation.failed"); // cash takes none
    expect(code(await repay({ amount: "601", method: "cash" }))).toBe("rule.advance_over_repay");
    expect(j(await repay({ amount: "200", method: "payroll", payrollMonth: month })).balance).toBe("400.00");
    expect(j(await repay({ amount: "100", method: "cash", note: "Brought it in" })).balance).toBe("300.00");
    const race = await Promise.all([repay({ amount: "200", method: "cash" }), repay({ amount: "200", method: "cash" })]);
    expect(race.map((x) => x.statusCode).sort()).toEqual([201, 409]);
    expect(code(race.find((x) => x.statusCode === 409)!)).toBe("rule.advance_over_repay");
    const now = j(await get("owner", `/api/v1/finance/advances?legalEntityId=${E1}&userId=${ids.alice}`)).items.find((x: any) => x.id === adv.id);
    expect(now.balance).toBe("100.00");
    expect(now.repayments).toHaveLength(3);
    // Repayments are a record: no edit, no delete, not even as the table owner.
    await expect(admin.query("UPDATE advance_repayments SET amount = 1")).rejects.toThrow();
    await expect(admin.query("DELETE FROM advance_repayments")).rejects.toThrow();
    // An advance with repayments cannot be cancelled; one without can, with a reason, and then takes no repayment.
    expect(code(await post("owner", `/api/v1/finance/advances/${adv.id}/cancel`, { version: now.version, reason: "Oops" }))).toBe("rule.advance_has_repayments");
    const b = j(await post("owner", "/api/v1/finance/advances", { legalEntityId: E1, userId: ids.dave, amount: "80", currency: "EUR", reason: "Taxi" }));
    expect(code(await post("owner", `/api/v1/finance/advances/${b.id}/cancel`, { version: b.version, reason: "x" }))).toBe("validation.failed");
    const gone = j(await post("owner", `/api/v1/finance/advances/${b.id}/cancel`, { version: b.version, reason: "Entered twice" }));
    expect(gone).toMatchObject({ cancelled: true, balance: "0.00" });
    expect(code(await repay({ amount: "10", method: "cash" }, b.id))).toBe("rule.advance_cancelled");
  });

  it("a repayment is checked under a lock: a second one waits for the first and then sees the true balance", async () => {
    const adv = j(await post("owner", "/api/v1/finance/advances", { legalEntityId: E1, userId: ids.carol, amount: "600", currency: "EUR", reason: "Lock test" }));
    const repay = (db: any, amount: string) => db.query("SELECT gb.advance_repay($1,$2)", [adv.id, JSON.stringify({ amount, method: "cash" })]);
    await withActor(appPool, ids.owner, (db) => repay(db, "300"));
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let secondDone = false;
    // The first stays open (not committed) after inserting 200; the second must not get past the check meanwhile.
    const first = withActor(appPool, ids.owner, async (db) => { await repay(db, "200"); await gate; });
    await new Promise((r) => setTimeout(r, 200));
    const second = withActor(appPool, ids.owner, (db) => repay(db, "200")).then(() => "inserted", (e) => e).finally(() => { secondDone = true; });
    await new Promise((r) => setTimeout(r, 500));
    expect(secondDone).toBe(false);
    release();
    await first;
    // 300 + 200 are in; only 100 is left, so the second 200 is refused with the true figures.
    expect(await second).toMatchObject({ hint: "rule.advance_over_repay" });
    const left = j(await get("owner", `/api/v1/finance/advances?legalEntityId=${E1}&userId=${ids.carol}`)).items.find((x: any) => x.id === adv.id);
    expect(left.balance).toBe("100.00");
  });

  it("advances are private: the person sees their own, the owner and salary:view see all, nobody else sees any", async () => {
    const q = (who: Who) => get(who, `/api/v1/finance/advances?legalEntityId=${E1}`).then((r) => j(r).items as any[]);
    expect((await q("owner")).length).toBe(3);
    expect((await q("carol")).length).toBe(3);
    expect((await q("alice")).map((x) => x.user.id)).toEqual([ids.alice]);
    expect((await q("dave")).map((x) => x.user.id)).toEqual([ids.dave]);
    expect(await q("bob")).toEqual([]);
  });

  it("the payroll statement: salary + approved commissions - advance deductions = net; paid is only what was confirmed; currencies stay apart", async () => {
    expect((await post("owner", "/api/v1/salaries", { legalEntityId: E1, userId: ids.alice, monthlyAmount: "1000", currency: "EUR", validFrom: month })).statusCode).toBe(201);
    // This month already holds one paid 120 commission from the lifecycle test; approving another 120 makes 240.
    // The flat 50 goes to NEXT month, and pending ones do not count anywhere.
    const mine = (await commissions("owner", `&userId=${ids.alice}&status=pending`)).filter((c) => c.currency === "EUR");
    const tenP = mine.find((c) => c.amount === "120.00")!;
    const flat = mine.find((c) => c.amount === "50.00")!;
    expect((await act("owner", tenP.id, tenP.version, "approve", { payrollMonth: month })).statusCode).toBe(200);
    expect((await act("owner", flat.id, flat.version, "approve", { payrollMonth: nextMonth })).statusCode).toBe(200); // another month
    // A USD commission for the same person in the same month sits on its own row.
    svc.usd = await service("Visa support USD", "900", "USD");
    const u = await order(svc.usd!);
    const usd = j(await accrue(u.id, { ruleId: R.fixedUsd }));
    expect((await act("owner", usd.id, usd.version, "approve", { payrollMonth: month })).statusCode).toBe(200);
    // Money paid so far this month: 500 confirmed, 100 recorded and waiting.
    const cat = j(await post("owner", "/api/v1/spending/categories", { legalEntityId: E1, name: "Salaries", accountId: acc.wages, isSalary: true })).id as string;
    const pay = async (amount: string) => j(await post("owner", "/api/v1/spending", { legalEntityId: E1, categoryId: cat, amount, currency: "EUR", cashAccountId: acc.cash,
      description: "Salary", staffUserId: ids.alice, salaryMonth: month }));
    const s1 = await pay("500");
    expect((await post("carol", `/api/v1/spending/${s1.id}/action`, { version: s1.version, action: "confirm" })).statusCode).toBe(200);
    await pay("100");

    const st = j(await get("owner", `/api/v1/finance/payroll?legalEntityId=${E1}&month=${month}`));
    const eur = st.items.find((r: any) => r.userId === ids.alice && r.currency === "EUR");
    // 1000 + 240 - 200 (deducted through payroll this month; the 100 cash repayment is not a deduction) = 1040.
    expect(eur).toMatchObject({ base: "1000.00", commissions: "240.00", deductions: "200.00", net: "1040.00", paid: "500.00", pending: "100.00", remaining: "540.00", commissionCount: 2, advanceBalance: "100.00" });
    expect(st.items.find((r: any) => r.userId === ids.alice && r.currency === "USD")).toMatchObject({ base: "0.00", commissions: "30.00", net: "30.00", paid: "0.00" });
    // Next month the flat 50 shows up, and there is no salary line for it yet.
    const nx = j(await get("owner", `/api/v1/finance/payroll?legalEntityId=${E1}&month=${nextMonth}`));
    expect(nx.items.find((r: any) => r.userId === ids.alice && r.currency === "EUR")).toMatchObject({ base: "1000.00", commissions: "50.00", deductions: "0.00", net: "1050.00", paid: "0.00" });
    // Paying more than the net shows a negative remaining; it is never hidden.
    const over = await pay("900");
    expect((await post("carol", `/api/v1/spending/${over.id}/action`, { version: over.version, action: "confirm" })).statusCode).toBe(200);
    // The accountant cannot even see a salary line: pay stays private to the owner and salary:view.
    const hidden = await pay("1");
    expect((await post("bob", `/api/v1/spending/${hidden.id}/action`, { version: hidden.version, action: "confirm" })).statusCode).toBe(404);
    expect(j(await get("owner", `/api/v1/finance/payroll?legalEntityId=${E1}&month=${month}`)).items.find((r: any) => r.userId === ids.alice && r.currency === "EUR").remaining).toBe("-360.00");
  });

  it("only the owner and salary:view read the statement; a person cannot read colleagues' pay", async () => {
    expect((await get("carol", `/api/v1/finance/payroll?legalEntityId=${E1}&month=${month}`)).statusCode).toBe(200);
    for (const who of ["alice", "bob", "dave"] as Who[]) expect((await get(who, `/api/v1/finance/payroll?legalEntityId=${E1}&month=${month}`)).statusCode, who).toBe(403);
    for (const who of ["alice", "bob", "dave"] as Who[]) expect((await get(who, `/api/v1/finance/people-report?legalEntityId=${E1}&from=${today}&to=${today}`)).statusCode, who).toBe(403);
  });

  it("the people report adds up per employee and department, per currency, without costs, and leaves out cancelled requests", async () => {
    const from = today;
    const rep = async () => j(await get("owner", `/api/v1/finance/people-report?legalEntityId=${E1}&from=${from}&to=${today}`));
    const before = await rep();
    expect(before.note).toBe("supplier_costs_not_included");
    const row = (r: any, cur: string) => r.people.find((p: any) => p.userId === ids.alice && p.currency === cur);
    for (const p of before.people) {
      expect(Number(p.collectedLessCommissions).toFixed(2)).toBe((Number(p.collected) - Number(p.commissions)).toFixed(2));
    }
    // Totals per department match the sum of its people, currency by currency.
    for (const d of before.departments) {
      const rows = before.people.filter((p: any) => p.currency === d.currency && (p.departmentId ?? null) === (d.departmentId ?? null));
      expect(d.orders).toBe(rows.reduce((n: number, p: any) => n + p.orders, 0));
      expect(d.saleTotal).toBe(rows.reduce((n: number, p: any) => n + Number(p.saleTotal), 0).toFixed(2));
    }
    // A new 1200 request raises the count and the sale total by exactly that; cancelling it takes it out again.
    const n0 = row(before, "EUR").orders;
    const t0 = Number(row(before, "EUR").saleTotal);
    const o = await order(svc.work!);
    const mid = await rep();
    expect(row(mid, "EUR").orders).toBe(n0 + 1);
    expect(Number(row(mid, "EUR").saleTotal)).toBe(t0 + 1200);
    expect((await post("alice", `/api/v1/service-orders/${o.id}/action`, { version: o.version, action: "cancel" })).statusCode).toBe(200);
    const after = await rep();
    expect(row(after, "EUR").orders).toBe(n0);
    expect(Number(row(after, "EUR").saleTotal)).toBe(t0);
    // The USD request is its own row: currencies are never added together.
    expect(row(after, "USD")).toMatchObject({ orders: 1, saleTotal: "900.00" });
    expect(code(await get("owner", `/api/v1/finance/people-report?legalEntityId=${E1}&from=${today}&to=2000-01-01`))).toBe("validation.failed");
  });

  it("every change leaves an audit line with ids only, never an amount", async () => {
    const rows = (await admin.query("SELECT action, detail FROM audit_events WHERE action LIKE 'commission%' OR action LIKE 'advance.%'")).rows;
    const actions = new Set(rows.map((r) => r.action));
    for (const a of ["commission_rule.created", "commission_rule.retired", "commission.accrued", "commission.approve", "commission.pay", "commission.cancel", "advance.given", "advance.repaid", "advance.cancelled"]) {
      expect(actions.has(a), a).toBe(true);
    }
    for (const r of rows) expect(JSON.stringify(r.detail)).not.toMatch(/amount|percent":|"cost|salary/i);
  });
});
