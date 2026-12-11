import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Owner price list per country and service, and service requests with a locked price (Mohamed's §15 and the
// Work Inside Albania pricing rule): staff never set a price, money waiting for confirmation is shown apart from
// confirmed money, remaining = agreed price - confirmed payments, and "Paid in Full" at 0.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_services";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: service price list and service requests", () => {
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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, `${k}@svc.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u, p]);
    await grant(ids.owner, "*:*");
    for (const p of ["candidate:view", "candidate:update", "ledger:create", "ledger:view"]) await grant(ids.alice, p);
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
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@svc.test`, password: PW } });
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

  it("only the owner keeps the price list; staff see the candidate price, never the agency price", async () => {
    expect((await post("alice", "/api/v1/services", { legalEntityId: E1, country: "AL", kind: "employment", name: "Nope" })).statusCode).toBe(403);
    expect((await post("bob", "/api/v1/services", { legalEntityId: E1, country: "AL", kind: "employment", name: "Nope" })).statusCode).toBe(403);
    const s = await service("Work Inside Albania");
    expect(code(await post("owner", "/api/v1/services", { legalEntityId: E1, country: "al", kind: "employment", name: "work inside albania" }))).toBe("rule.service_duplicate");
    // The same name in another country is a separate service; tourism and employment never share a price.
    await service("Work Inside Albania", "employment", "IT");
    const tour = await service("Tourist visa", "tourism");
    expect((await post("alice", `/api/v1/services/${s}/prices`, { candidatePrice: "500", currency: "EUR" })).statusCode).toBe(403);
    expect(code(await post("owner", `/api/v1/services/${s}/prices`, { candidatePrice: "500", currency: "EUR", requiredAdvance: "600" }))).toBe("validation.failed");
    const p = await post("owner", `/api/v1/services/${s}/prices`, { candidatePrice: "500", agencyPrice: "350", currency: "eur", requiredAdvance: "200" });
    expect(p.statusCode).toBe(201);
    expect(j(p).items[0]).toMatchObject({ candidatePrice: "500.00", agencyPrice: "350.00", currency: "EUR", requiredAdvance: "200.00", validFrom: today });
    await post("owner", `/api/v1/services/${tour}/prices`, { candidatePrice: "80", currency: "EUR" });

    const staff = j(await get("alice", `/api/v1/services?legalEntityId=${E1}&country=AL`)).items;
    expect(staff.find((x: any) => x.id === s).price).toMatchObject({ candidatePrice: "500.00", agencyPrice: null, currency: "EUR", requiredAdvance: "200.00" });
    expect(staff.find((x: any) => x.id === tour).price.candidatePrice).toBe("80.00");
    expect(j(await get("owner", `/api/v1/services?legalEntityId=${E1}&country=AL`)).items.find((x: any) => x.id === s).price.agencyPrice).toBe("350.00");
    expect((await get("alice", `/api/v1/services/${s}/prices`)).statusCode).toBe(403);
    // An inactive service disappears from staff lists.
    const old = await service("Old service");
    const v = j(await get("owner", `/api/v1/services?legalEntityId=${E1}&all=true`)).items.find((x: any) => x.id === old).version;
    expect(j(await patch("owner", `/api/v1/services/${old}`, { version: v, status: "inactive" })).status).toBe("inactive");
    expect(j(await get("alice", `/api/v1/services?legalEntityId=${E1}`)).items.some((x: any) => x.id === old)).toBe(false);
  });

  it("Work Inside Albania: price 500, 200 confirmed leaves 300, 300 more is Paid in Full", async () => {
    const s = await byName("Work Inside Albania");
    const c = await candidate();
    // Staff can never send a price.
    expect(code(await post("alice", `/api/v1/candidates/${c}/service-orders`, { serviceId: s, agreedPrice: "1" }))).toBe("validation.failed");
    expect((await post("carol", `/api/v1/candidates/${c}/service-orders`, { serviceId: s })).statusCode).toBe(403);
    const r = await post("alice", `/api/v1/candidates/${c}/service-orders`, { serviceId: s, advance: advance("200", { reference: "R-1" }) });
    expect(r.statusCode).toBe(201);
    const o = j(r);
    expect(o).toMatchObject({ status: "submitted", priceSet: true, agreedPrice: "500.00", currency: "EUR", requiredAdvance: "200.00",
      confirmedPaid: "0.00", pendingPaid: "200.00", remaining: "500.00", paidInFull: false, payer: "candidate" });
    expect(o.number).toMatch(/^REQ-\d{4}-000001$/);
    expect(o.payments).toHaveLength(1);
    expect(o.payments[0]).toMatchObject({ status: "recorded", amount: "200.00", method: "cash", receivedByName: "alice", createdByName: "alice" });
    // The person who recorded the money cannot confirm it; someone else does.
    expect((await confirm("alice", o.payments[0].id)).statusCode).not.toBe(200);
    expect((await confirm("bob", o.payments[0].id)).statusCode).toBe(200);
    const after = j(await get("carol", `/api/v1/service-orders/${o.id}`));
    expect(after).toMatchObject({ agreedPrice: "500.00", confirmedPaid: "200.00", pendingPaid: "0.00", remaining: "300.00", paidInFull: false });
    expect(after.payments[0].confirmedByName).toBe("bob");
    // More than what is open is refused, also counting money still waiting for confirmation.
    expect(code(await post("alice", `/api/v1/service-orders/${o.id}/payments`, advance("301")))).toBe("rule.service_overpayment");
    const p2 = j(await post("alice", `/api/v1/service-orders/${o.id}/payments`, advance("300", { method: "bank_transfer" })));
    expect(p2).toMatchObject({ pendingPaid: "300.00", remaining: "300.00", paidInFull: false });
    expect(code(await post("alice", `/api/v1/service-orders/${o.id}/payments`, advance("1")))).toBe("rule.service_overpayment");
    expect((await confirm("bob", p2.payments.find((x: any) => x.status === "recorded").id)).statusCode).toBe(200);
    const done = j(await get("alice", `/api/v1/candidates/${c}/service-orders`)).items[0];
    expect(done).toMatchObject({ agreedPrice: "500.00", confirmedPaid: "500.00", pendingPaid: "0.00", remaining: "0.00", paidInFull: true });
    // A later change in the price list never touches a request that is already priced.
    await post("owner", `/api/v1/services/${s}/prices`, { candidatePrice: "650", currency: "EUR" });
    expect(j(await get("alice", `/api/v1/service-orders/${o.id}`)).agreedPrice).toBe("500.00");
    // The money is booked once, on the candidate.
    expect(j(await get("owner", `/api/v1/finance/payments/${o.payments[0].id}`)).party).toMatchObject({ kind: "candidate", id: c });
  });

  it("a double click creates one request and one payment", async () => {
    const s = await byName("Tourist visa");
    const c = await candidate();
    const key = randomUUID();
    const body = { serviceId: s, advance: advance("50") };
    const [a, b] = await Promise.all([
      post("alice", `/api/v1/candidates/${c}/service-orders`, body, key),
      post("alice", `/api/v1/candidates/${c}/service-orders`, body, key),
    ]);
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect(j(a).id).toBe(j(b).id);
    const all = j(await get("alice", `/api/v1/candidates/${c}/service-orders`)).items;
    expect(all).toHaveLength(1);
    expect(all[0].payments).toHaveLength(1);
    // A zero advance means no money came in: no payment.
    const z = j(await post("alice", `/api/v1/candidates/${c}/service-orders`, { serviceId: s, advance: advance("0") }));
    expect(z.payments).toHaveLength(0);
  });

  it("no price yet: the request stays a draft until the owner sets one", async () => {
    const s = await service("Seasonal work", "employment", "IT");
    const c = await candidate();
    expect(code(await post("alice", `/api/v1/candidates/${c}/service-orders`, { serviceId: s }))).toBe("rule.service_price_not_set");
    const d = j(await post("alice", `/api/v1/candidates/${c}/service-orders`, { serviceId: s, submit: false }));
    expect(d).toMatchObject({ status: "draft", priceSet: false, agreedPrice: null, remaining: null });
    expect(code(await post("alice", `/api/v1/service-orders/${d.id}/payments`, advance("10")))).toBe("rule.service_price_not_set");
    expect(code(await post("alice", `/api/v1/service-orders/${d.id}/action`, { version: d.version, action: "submit" }))).toBe("rule.service_price_not_set");
    await post("owner", `/api/v1/services/${s}/prices`, { candidatePrice: "1200", currency: "EUR" });
    const priced = j(await post("alice", `/api/v1/service-orders/${d.id}/action`, { version: d.version, action: "refresh_price" }));
    expect(priced).toMatchObject({ status: "draft", agreedPrice: "1200.00" });
    expect(code(await post("alice", `/api/v1/service-orders/${d.id}/action`, { version: priced.version, action: "refresh_price" }))).toBe("rule.service_price_locked");
    expect(j(await post("alice", `/api/v1/service-orders/${d.id}/action`, { version: priced.version, action: "submit" })).status).toBe("submitted");
  });

  it("only the owner corrects a request's price, with a reason, never below what was paid", async () => {
    const s = await service("Family reunion", "family");
    await post("owner", `/api/v1/services/${s}/prices`, { candidatePrice: "900", currency: "EUR" });
    const c = await candidate();
    const o = j(await post("alice", `/api/v1/candidates/${c}/service-orders`, { serviceId: s, advance: advance("400") }));
    await confirm("bob", o.payments[0].id);
    const v = j(await get("alice", `/api/v1/service-orders/${o.id}`)).version;
    expect((await post("alice", `/api/v1/service-orders/${o.id}/price`, { version: v, amount: "800", reason: "discount" })).statusCode).toBe(403);
    expect((await post("bob", `/api/v1/service-orders/${o.id}/price`, { version: v, amount: "800", reason: "discount" })).statusCode).toBe(403);
    expect(code(await post("owner", `/api/v1/service-orders/${o.id}/price`, { version: v, amount: "300", reason: "discount" }))).toBe("rule.service_price_below_paid");
    const fixed = j(await post("owner", `/api/v1/service-orders/${o.id}/price`, { version: v, amount: "800", reason: "family discount" }));
    expect(fixed).toMatchObject({ agreedPrice: "800.00", confirmedPaid: "400.00", remaining: "400.00" });
    expect(fixed.priceChanges).toEqual([expect.objectContaining({ from: "900.00", to: "800.00", reason: "family discount", byName: "owner" })]);
    // Cancelling a request that has money on it is the owner's call.
    expect(code(await post("alice", `/api/v1/service-orders/${o.id}/action`, { version: fixed.version, action: "cancel" }))).toBe("rule.service_order_has_payments");
    expect(j(await post("owner", `/api/v1/service-orders/${o.id}/action`, { version: fixed.version, action: "cancel" })).status).toBe("cancelled");
    expect(code(await post("alice", `/api/v1/service-orders/${o.id}/payments`, advance("10")))).toBe("rule.service_order_cancelled");
  });

  it("an agency pays only for its own candidates, and the money is booked on the agency", async () => {
    const s = await byName("Work Inside Albania");
    const direct = await candidate();
    expect(code(await post("alice", `/api/v1/candidates/${direct}/service-orders`, { serviceId: s, payer: "agency" }))).toBe("rule.service_payer_agency");
    const c = await candidate();
    await admin.query("UPDATE candidates SET agency_id = $1 WHERE id = $2", [agency, c]);
    const o = j(await post("alice", `/api/v1/candidates/${c}/service-orders`, { serviceId: s, payer: "agency", advance: advance("100") }));
    expect(o.payer).toBe("agency");
    expect(o.agency.id).toBe(agency);
    expect(j(await get("owner", `/api/v1/service-orders/${o.id}`)).agency.name).toBe("Agency S");
    expect(j(await get("owner", `/api/v1/finance/payments/${o.payments[0].id}`)).party).toMatchObject({ kind: "agency", id: agency });
  });

  it("staff only see cash boxes when they may record money; direct writes are refused", async () => {
    const boxes = j(await get("alice", `/api/v1/finance/cash-accounts?legalEntityId=${E1}`)).items;
    expect(boxes.map((b: any) => b.id)).toEqual([acc.cash]);
    expect(j(await get("carol", `/api/v1/finance/cash-accounts?legalEntityId=${E1}`)).items).toEqual([]);
    const c = await appPool.connect();
    try {
      await expect(c.query("UPDATE service_orders SET agreed_price = 1")).rejects.toMatchObject({ code: "42501" });
      await expect(c.query("INSERT INTO service_prices (legal_entity_id, service_id, candidate_price, currency, valid_from, created_by) SELECT legal_entity_id, id, 1, 'EUR', current_date, $1 FROM services LIMIT 1",
        [ids.owner])).rejects.toMatchObject({ code: "42501" });
    } finally { c.release(); }
  });
});
