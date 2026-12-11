import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";
import { periodRange } from "./spending";

// Spending, staff salaries and reports (item 6).
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_spending";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: spending, salaries and reports", () => {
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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, `${k}@spend.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u, p]);
    await grant(ids.owner, "*:*");
    for (const p of ["candidate:view", "candidate:update", "candidate:create", "ledger:create", "ledger:view"]) await grant(ids.alice, p);
    for (const p of ["agency:view", "agency:create", "agency:update"]) await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'assigned')", [ids.alice, p]);
    for (const p of ["candidate:view", "ledger:view", "ledger:post"]) await grant(ids.bob, p);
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
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@spend.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
    const mk = async (c: string, name: string, kind: string) =>
      j(await post("owner", "/api/v1/ledger/accounts", { legalEntityId: E1, code: c, name, kind })).id as string;
    acc.cash = await mk("1000", "Cash box Tirana", "asset");
    acc.receivable = await mk("1100", "Receivables", "asset");
    acc.payable = await mk("2000", "Payables", "liability");
    acc.income = await mk("4000", "Service fees", "income");
    acc.rent = await mk("6000", "Rent", "expense");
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

  const cat: Record<string, string> = {};
  const act = (who: Who, id: string, version: number, action: string, reason?: string) =>
    post(who, `/api/v1/spending/${id}/action`, { version, action, ...(reason ? { reason } : {}) });

  it("week and month ranges follow the calendar (Monday to Sunday, first to last day)", () => {
    expect(periodRange("week", "2026-12-11")).toEqual({ from: "2026-12-07", to: "2026-12-13" });
    expect(periodRange("week", "2026-12-07")).toEqual({ from: "2026-12-07", to: "2026-12-13" });
    expect(periodRange("month", "2026-02-15")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(periodRange("day", "2026-12-11")).toEqual({ from: "2026-12-11", to: "2026-12-11" });
  });

  it("the owner sets spending categories on expense accounts only; staff cannot", async () => {
    expect(code(await post("owner", "/api/v1/spending/categories", { legalEntityId: E1, name: "Wrong", accountId: acc.income }))).toBe("rule.spend_account");
    expect((await post("alice", "/api/v1/spending/categories", { legalEntityId: E1, name: "Rent", accountId: acc.rent })).statusCode).toBe(403);
    cat.rent = j(await post("owner", "/api/v1/spending/categories", { legalEntityId: E1, name: "Office rent", accountId: acc.rent })).id;
    cat.salary = j(await post("owner", "/api/v1/spending/categories", { legalEntityId: E1, name: "Salaries", accountId: acc.wages, isSalary: true })).id;
    expect(code(await post("owner", "/api/v1/spending/categories", { legalEntityId: E1, name: "office RENT", accountId: acc.rent }))).toBe("rule.spend_category_name");
    expect(j(await get("alice", `/api/v1/spending/categories?legalEntityId=${E1}`)).items.map((c: any) => c.name)).toEqual(["Office rent", "Salaries"]);
  });

  it("staff record spending, someone else confirms it into the ledger, and a mistake is reversed with a reason", async () => {
    const key = randomUUID();
    const body = { legalEntityId: E1, categoryId: cat.rent, amount: "120", currency: "eur", spendDate: today, cashAccountId: acc.cash, paidTo: "Landlord", description: "December rent" };
    const r = await post("alice", "/api/v1/spending", body, key);
    expect(r.statusCode).toBe(201);
    expect((await post("alice", "/api/v1/spending", body, key)).headers["idempotency-replayed"]).toBe("true");
    const x = j(r);
    expect(x).toMatchObject({ status: "recorded", amount: "120.00", currency: "EUR", category: "Office rent", number: null });
    expect(code(await act("alice", x.id, 1, "confirm"))).toBe("auth.forbidden"); // confirming needs ledger:post
    const c = j(await act("bob", x.id, 1, "confirm"));
    expect(c.status).toBe("confirmed");
    expect(c.number).toMatch(/^EXP-\d{4}-000001$/);
    const lines = (await admin.query(
      `SELECT a.code, l.debit::text, l.credit::text FROM expenses x JOIN journal_lines l ON l.entry_id = x.journal_entry_id JOIN ledger_accounts a ON a.id = l.account_id
        WHERE x.id = $1 ORDER BY l.line_no`, [x.id])).rows;
    expect(lines).toEqual([{ code: "6000", debit: "120.00", credit: "0.00" }, { code: "1000", debit: "0.00", credit: "120.00" }]);
    const je = (await admin.query("SELECT journal_entry_id FROM expenses WHERE id=$1", [x.id])).rows[0].journal_entry_id;
    const jev = (await admin.query("SELECT version FROM journal_entries WHERE id=$1", [je])).rows[0].version;
    expect(code(await post("owner", `/api/v1/ledger/entries/${je}/reverse`, { version: jev, reason: "wrong screen" }))).toBe("rule.finance_from_document");
    expect(code(await act("owner", x.id, 2, "reverse"))).toBe("rule.ledger_reason");
    expect(j(await act("owner", x.id, 2, "reverse", "Paid twice by mistake")).status).toBe("reversed");
    await expect(admin.query("UPDATE expenses SET amount = 1 WHERE id = $1", [x.id])).rejects.toThrow();
  });

  it("salaries: the owner sets and pays them; staff see only their own; the sheet shows paid and remaining", async () => {
    const month = today.slice(0, 7);
    expect((await post("alice", "/api/v1/salaries", { legalEntityId: E1, userId: ids.alice, monthlyAmount: "900", currency: "EUR" })).statusCode).toBe(403);
    expect((await post("owner", "/api/v1/salaries", { legalEntityId: E1, userId: ids.alice, monthlyAmount: "800", currency: "EUR", validFrom: month })).statusCode).toBe(201);
    const pay = { legalEntityId: E1, categoryId: cat.salary, amount: "500", currency: "EUR", spendDate: today, cashAccountId: acc.cash, description: "Salary advance" };
    expect(code(await post("owner", "/api/v1/spending", pay))).toBe("rule.spend_salary_fields"); // a salary names the person and the month
    expect(code(await post("owner", "/api/v1/spending", { ...pay, staffUserId: ids.alice, salaryMonth: month }))).toBeUndefined();
    expect((await post("alice", "/api/v1/spending", { ...pay, staffUserId: ids.alice, salaryMonth: month })).statusCode).toBe(403);
    const mine = j(await get("owner", `/api/v1/spending?legalEntityId=${E1}&status=recorded`)).items.find((x: any) => x.isSalary);
    expect(j(await act("owner", mine.id, 1, "confirm")).status).toBe("confirmed"); // the owner may confirm his own
    const sheet = j(await get("owner", `/api/v1/salaries?legalEntityId=${E1}&month=${month}`));
    expect(sheet.items).toEqual([{ userId: ids.alice, name: "alice", monthlyAmount: "800.00", currency: "EUR", paid: "500.00", pending: "0.00", remaining: "300.00" }]);
    expect(sheet.staff.length).toBeGreaterThan(0);
    expect((await get("bob", `/api/v1/salaries?legalEntityId=${E1}&month=${month}`)).statusCode).toBe(403);
    expect(j(await get("bob", `/api/v1/spending?legalEntityId=${E1}`)).items.some((x: any) => x.isSalary)).toBe(false);
    expect(j(await get("alice", `/api/v1/spending?legalEntityId=${E1}`)).items.some((x: any) => x.isSalary)).toBe(true);
    const memo = (await admin.query("SELECT e.memo FROM expenses x JOIN journal_entries e ON e.id = x.journal_entry_id WHERE x.id=$1", [mine.id])).rows[0].memo;
    expect(memo).not.toMatch(/alice/i);
  });

  it("the report counts confirmed money only, shows waiting money apart, and is for the owner or report:view", async () => {
    await post("alice", "/api/v1/spending", { legalEntityId: E1, categoryId: cat.rent, amount: "40", currency: "EUR", spendDate: today, cashAccountId: acc.cash, description: "Taxi to embassy" });
    const r = j(await get("owner", `/api/v1/reports/summary?legalEntityId=${E1}&period=month&date=${today}`));
    expect(r.totals).toEqual([{ currency: "EUR", moneyIn: "0.00", moneyOut: "500.00", net: "-500.00", pendingIn: "0.00", pendingOut: "40.00" }]);
    expect(r.byCategory).toEqual([{ category: "Salaries", currency: "EUR", amount: "500.00" }]);
    expect(r.byCashBox[0]).toMatchObject({ currency: "EUR", moneyOut: "500.00" });
    expect((await get("alice", `/api/v1/reports/summary?legalEntityId=${E1}`)).statusCode).toBe(403);
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'report:view','all')", [ids.bob]);
    expect((await get("bob", `/api/v1/reports/summary?legalEntityId=${E1}&period=week`)).statusCode).toBe(200);
    expect(code(await get("owner", `/api/v1/reports/summary?legalEntityId=${E1}&period=custom&from=2026-01-01&to=2027-12-31`))).toBe("rule.report_period");
  });
});
