import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Invoices, credit notes, supplier bills, payments and allocations (blueprint §13, T37/T38): an invoice is only paid through
// an allocation, never more than is open, only by the same party in the same currency; posted documents never change, they
// are voided (with a reversing entry) only while nothing settles them.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_finance";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: invoices and payments", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // alice prepares documents and records payments; bob approves, posts, confirms, allocates and voids; carol only reads.
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), carol: randomUUID(), plain: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", bob: "", carol: "", plain: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object) =>
    app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": randomUUID() }), payload: body });
  const put = (who: Who, url: string, body: object) =>
    app.inject({ method: "PUT", url, headers: h(who, { "idempotency-key": randomUUID() }), payload: body });
  const get = (who: Who, url: string) => app.inject({ url, headers: h(who) });
  const code = (r: { body: string }) => j(r).error?.code;

  const acc: Record<string, string> = {};
  const party: Record<string, string> = {};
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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, `${k}@fin.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u, p]);
    await grant(ids.owner, "*:*");
    for (const u of [ids.alice, ids.bob, ids.carol]) await grant(u, "ledger:view");
    await grant(ids.alice, "ledger:create");
    for (const p of ["ledger:create", "ledger:approve", "ledger:post", "ledger:reverse", "price:view_sale"]) await grant(ids.bob, p);
    await grant(ids.bob, "ledger:manage"); // owner-only: refused even when granted
    party.agency = (await admin.query("INSERT INTO agencies (legal_entity_id, name, country, creator_user_id) VALUES ($1,'Agency F','NP',$2) RETURNING id",
      [E1, ids.owner])).rows[0].id;
    party.agency2 = (await admin.query("INSERT INTO agencies (legal_entity_id, name, country, creator_user_id) VALUES ($1,'Agency G','NP',$2) RETURNING id",
      [E1, ids.owner])).rows[0].id;
    party.employer = (await admin.query("INSERT INTO employers (legal_entity_id, name, creator_user_id) VALUES ($1,'Employer F',$2) RETURNING id",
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
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@fin.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
    const mk = async (c: string, name: string, kind: string) =>
      j(await post("owner", "/api/v1/ledger/accounts", { legalEntityId: E1, code: c, name, kind })).id as string;
    acc.bank = await mk("1000", "Bank", "asset");
    acc.receivable = await mk("1100", "Receivables", "asset");
    acc.payable = await mk("2000", "Payables", "liability");
    acc.income = await mk("4000", "Service fees", "income");
    acc.expense = await mk("5000", "Recruitment costs", "expense");
    expect((await post("owner", "/api/v1/ledger/periods", { legalEntityId: E1, startsOn: `${month}-01`, endsOn: monthEnd })).statusCode).toBe(201);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  const invoice = (who: Who, total: string, extra: object = {}) => post(who, "/api/v1/finance/documents", {
    legalEntityId: E1, kind: "sales_invoice", partyKind: "agency", partyId: party.agency, currency: "EUR", docDate: today,
    memo: "Placement fee", lines: [{ accountId: acc.income, description: "Placement", amount: total }], ...extra,
  });
  const docAct = async (who: Who, id: string, action: string, reason?: string) => {
    const v = j(await get("owner", `/api/v1/finance/documents/${id}`)).version;
    return post(who, `/api/v1/finance/documents/${id}/action`, { version: v, action, ...(reason ? { reason } : {}) });
  };
  const postDoc = async (r: { statusCode: number; body: string }) => {
    expect(r.statusCode).toBe(201);
    const id = j(r).id as string;
    expect((await docAct("alice", id, "submit")).statusCode).toBe(200);
    expect((await docAct("bob", id, "approve")).statusCode).toBe(200);
    const p = await docAct("bob", id, "post");
    expect(p.statusCode).toBe(200);
    return j(p);
  };
  const pay = (who: Who, body: object) => post(who, "/api/v1/finance/payments", {
    legalEntityId: E1, direction: "received", side: "receivable", partyKind: "agency", partyId: party.agency, currency: "EUR",
    amount: "1000", payDate: today, cashAccountId: acc.bank, ...body,
  });
  const payAct = async (who: Who, id: string, action: string, reason?: string) => {
    const v = j(await get("owner", `/api/v1/finance/payments/${id}`)).version;
    return post(who, `/api/v1/finance/payments/${id}/action`, { version: v, action, ...(reason ? { reason } : {}) });
  };
  const confirmed = async (body: object = {}) => {
    const r = await pay("alice", body);
    expect(r.statusCode).toBe(201);
    const c = await payAct("bob", j(r).id, "confirm");
    expect(c.statusCode).toBe(200);
    return j(c);
  };
  const allocate = (who: Who, paymentId: string, documentId: string, amount: string) =>
    post(who, "/api/v1/finance/allocations", { paymentId, documentId, amount });

  it("only the owner chooses the control accounts, and they must be the right kind", async () => {
    // Posting needs them first.
    const early = j(await invoice("alice", "10")).id;
    await docAct("alice", early, "submit");
    await docAct("bob", early, "approve");
    expect(code(await docAct("bob", early, "post"))).toBe("rule.finance_settings");
    await docAct("bob", early, "return", "not yet");
    expect((await docAct("alice", early, "discard")).statusCode).toBe(200);

    const body = { legalEntityId: E1, receivableAccountId: acc.receivable, payableAccountId: acc.payable };
    expect((await put("bob", "/api/v1/finance/settings", body)).statusCode).toBe(403);
    expect(code(await put("owner", "/api/v1/finance/settings", { ...body, receivableAccountId: acc.income }))).toBe("rule.finance_control_account");
    const r = await put("owner", "/api/v1/finance/settings", body);
    expect(r.statusCode).toBe(200);
    expect(j(r).settings.receivableAccount.name).toBe("1100 Receivables");
    expect(j(await get("carol", `/api/v1/finance/settings?legalEntityId=${E1}`)).settings.payableAccount.id).toBe(acc.payable);
  });

  it("T37: invoice 3,000, receive 1,000 and allocate it: 2,000 stays open", async () => {
    expect((await invoice("carol", "3000")).statusCode).toBe(403);
    expect(code(await invoice("alice", "3000", { lines: [{ accountId: acc.expense, description: "Wrong", amount: "3000" }] }))).toBe("rule.finance_line_account");
    expect(code(await invoice("alice", "3000", { partyKind: "agency", partyId: randomUUID() }))).toBe("rule.finance_party");
    // Maker-checker: the preparer cannot approve their own invoice.
    const d = j(await invoice("alice", "3000")).id as string;
    await docAct("alice", d, "submit");
    expect((await docAct("alice", d, "approve")).statusCode).toBe(403);
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'ledger:approve','all')", [ids.alice]);
    expect(code(await docAct("alice", d, "approve"))).toBe("rule.ledger_self_approve");
    await admin.query("DELETE FROM scope_grants WHERE user_id = $1 AND permission = 'ledger:approve'", [ids.alice]);
    expect((await docAct("bob", d, "approve")).statusCode).toBe(200);
    const inv = j(await docAct("bob", d, "post"));
    expect(inv.status).toBe("posted");
    expect(inv.number).toMatch(/^INV-\d{4}-000001$/);
    expect(inv.openAmount).toBe("3000.00");
    // The ledger entry debits receivables for the agency.
    const je = j(await get("carol", `/api/v1/ledger/entries/${inv.journalEntryId}`));
    expect(je.status).toBe("posted");
    expect(je.sourceType).toBe("document");
    expect(je.lines.find((l: any) => l.account.id === acc.receivable)).toMatchObject({ debit: "3000.00", party: { kind: "agency", id: party.agency } });

    const p = await confirmed();
    expect(p.number).toMatch(/^RCPT-\d{4}-000001$/);
    expect(p.unallocated).toBe("1000.00");
    expect((await allocate("alice", p.id, d, "1000")).statusCode).toBe(403);
    const a = await allocate("bob", p.id, d, "1000");
    expect(a.statusCode).toBe(201);
    expect(j(a).document.openAmount).toBe("2000.00");
    expect(j(a).payment.unallocated).toBe("0.00");
    const s = j(await get("carol", `/api/v1/finance/party-summary?legalEntityId=${E1}&kind=agency&id=${party.agency}`)).items;
    expect(s).toEqual([expect.objectContaining({ side: "receivable", currency: "EUR", documents: "3000.00", received: "1000.00", openDocuments: "2000.00", balance: "2000.00" })]);
    const unpaid = j(await get("carol", `/api/v1/finance/documents?legalEntityId=${E1}&status=unpaid`)).items;
    expect(unpaid.map((x: any) => x.id)).toEqual([d]);
    expect(j(await get("plain", `/api/v1/finance/documents?legalEntityId=${E1}`)).items).toEqual([]);
    expect((await get("plain", `/api/v1/finance/documents/${d}`)).statusCode).toBe(404);
  });

  it("T38: never more than is open, never another party's or currency's document", async () => {
    const d = (await postDoc(await invoice("alice", "500"))).id as string;
    const big = await confirmed({ amount: "800" });
    expect(code(await allocate("bob", big.id, d, "600"))).toBe("rule.finance_over_open");
    // A payment from another agency, or in another currency, cannot settle this invoice.
    const other = await confirmed({ partyId: party.agency2, amount: "100" });
    expect(code(await allocate("bob", other.id, d, "100"))).toBe("rule.finance_allocation_match");
    const usd = await confirmed({ currency: "USD", amount: "100" });
    expect(code(await allocate("bob", usd.id, d, "100"))).toBe("rule.finance_allocation_match");
    // Two allocations from one payment may not exceed the payment.
    expect((await allocate("bob", big.id, d, "500")).statusCode).toBe(201);
    const d2 = (await postDoc(await invoice("alice", "700"))).id as string;
    expect(code(await allocate("bob", big.id, d2, "400"))).toBe("rule.finance_over_open");
    expect((await allocate("bob", big.id, d2, "300")).statusCode).toBe(201);
    // A recorded (unconfirmed) payment settles nothing; the recorder cannot confirm it themselves.
    const rec = j(await pay("bob", { amount: "50" }));
    expect(code(await allocate("bob", rec.id, d2, "50"))).toBe("rule.ledger_state");
    expect(code(await payAct("bob", rec.id, "confirm"))).toBe("rule.ledger_self_approve");
    expect(code(await pay("alice", { cashAccountId: acc.receivable }))).toBe("rule.finance_cash_account");
  });

  it("credit notes reduce what is open and are refunded by money paid out", async () => {
    const d = (await postDoc(await invoice("alice", "1000"))).id as string;
    const cn = (body: object) => post("alice", "/api/v1/finance/documents", {
      legalEntityId: E1, kind: "credit_note", partyKind: "agency", partyId: party.agency, currency: "EUR", docDate: today, memo: "Discount",
      lines: [{ accountId: acc.income, description: "Discount", amount: "200" }], ...body,
    });
    expect(code(await cn({ creditFor: d, partyId: party.agency2 }))).toBe("rule.finance_credit_target");
    const c = await postDoc(await cn({ creditFor: d }));
    expect(c.number).toMatch(/^CN-\d{4}-000001$/);
    expect(j(await get("carol", `/api/v1/finance/documents/${d}`)).openAmount).toBe("800.00");
    // A credit note bigger than what is still open is refused when posted.
    const tooBig = j(await cn({ creditFor: d, lines: [{ accountId: acc.income, description: "Too much", amount: "900" }] })).id;
    await docAct("alice", tooBig, "submit");
    await docAct("bob", tooBig, "approve");
    expect(code(await docAct("bob", tooBig, "post"))).toBe("rule.finance_over_open");
    // A standalone credit note (money owed back to the agency) is settled by a refund.
    const loose = await postDoc(await cn({ lines: [{ accountId: acc.income, description: "Goodwill", amount: "150" }] }));
    const refund = await confirmed({ direction: "paid", amount: "150" });
    expect(refund.number).toMatch(/^PAY-\d{4}-/);
    const inbound = await confirmed({ amount: "150" });
    expect(code(await allocate("bob", inbound.id, loose.id, "150"))).toBe("rule.finance_allocation_match");
    const a = await allocate("bob", refund.id, loose.id, "150");
    expect(j(a).document.openAmount).toBe("0.00");
  });

  it("supplier bills sit on the payable side and are paid out", async () => {
    expect((await post("alice", "/api/v1/finance/suppliers", { legalEntityId: E1, name: "X" })).statusCode).toBe(422);
    const sup = j(await post("alice", "/api/v1/finance/suppliers", { legalEntityId: E1, name: "Tirana Print", country: "al" }));
    expect(sup.country).toBe("AL");
    expect(code(await post("alice", "/api/v1/finance/suppliers", { legalEntityId: E1, name: "tirana print" }))).toBe("rule.finance_supplier_name");
    const bill = await postDoc(await post("alice", "/api/v1/finance/documents", {
      legalEntityId: E1, kind: "supplier_bill", partyKind: "supplier", partyId: sup.id, currency: "ALL", docDate: today, memo: "Brochures",
      externalRef: "F-2231", lines: [{ accountId: acc.expense, description: "Brochures", amount: "12000" }],
    }));
    expect(bill.side).toBe("payable");
    expect(bill.number).toMatch(/^BILL-/);
    const je = j(await get("carol", `/api/v1/ledger/entries/${bill.journalEntryId}`));
    expect(je.lines.find((l: any) => l.account.id === acc.payable)).toMatchObject({ credit: "12000.00", party: { kind: "supplier", id: sup.id } });
    // A sales invoice to a supplier, or money received from a supplier on the receivable side, is refused.
    expect(code(await invoice("alice", "10", { partyKind: "supplier", partyId: sup.id }))).toBe("rule.finance_party");
    expect(code(await pay("alice", { partyKind: "supplier", partyId: sup.id }))).toBe("rule.finance_party");
    const out = await confirmed({ direction: "paid", side: "payable", partyKind: "supplier", partyId: sup.id, currency: "ALL", amount: "12000" });
    expect(j(await allocate("bob", out.id, bill.id, "12000")).document.openAmount).toBe("0.00");
    const s = j(await get("carol", `/api/v1/finance/party-summary?legalEntityId=${E1}&kind=supplier&id=${sup.id}`)).items;
    expect(s).toEqual([expect.objectContaining({ side: "payable", currency: "ALL", documents: "12000.00", paid: "12000.00", balance: "0.00" })]);
  });

  it("void and reverse only while nothing settles them; posted records never change directly", async () => {
    const d = await postDoc(await invoice("alice", "400"));
    const p = await confirmed({ amount: "400" });
    const a = j(await allocate("bob", p.id, d.id, "400"));
    expect(code(await docAct("bob", d.id, "void", "issued twice"))).toBe("rule.finance_has_settlements");
    expect(code(await payAct("bob", p.id, "reverse", "bounced"))).toBe("rule.finance_has_settlements");
    // The ledger's own reverse refuses an entry that belongs to a document.
    const jv = j(await get("bob", `/api/v1/ledger/entries/${d.journalEntryId}`)).version;
    expect(code(await post("bob", `/api/v1/ledger/entries/${d.journalEntryId}/reverse`, { version: jv, reason: "try" }))).toBe("rule.finance_from_document");
    const allocId = a.payment.allocations[0].id as string;
    expect((await post("alice", `/api/v1/finance/allocations/${allocId}/reverse`, { reason: "wrong invoice" })).statusCode).toBe(403);
    const ra = j(await post("bob", `/api/v1/finance/allocations/${allocId}/reverse`, { reason: "wrong invoice" }));
    expect(ra.document.openAmount).toBe("400.00");
    expect(ra.payment.unallocated).toBe("400.00");
    expect(code(await docAct("bob", d.id, "void", "x"))).toBe("rule.ledger_reason");
    const v = j(await docAct("bob", d.id, "void", "issued twice"));
    expect(v.status).toBe("voided");
    expect(v.openAmount).toBe("0.00");
    expect(j(await get("carol", `/api/v1/ledger/entries/${v.voidEntryId}`)).reversalOf).toBe(d.journalEntryId);
    expect(j(await payAct("bob", p.id, "reverse", "bounced")).status).toBe("reversed");
    // Direct writes are refused to the app role.
    const c = await appPool.connect();
    try {
      await expect(c.query("UPDATE finance_documents SET total = 1 WHERE id = $1", [d.id])).rejects.toMatchObject({ code: "42501" });
      await expect(c.query("INSERT INTO payment_allocations (legal_entity_id, payment_id, document_id, amount, created_by) VALUES ($1,$2,$3,1,$4)",
        [E1, p.id, d.id, ids.owner])).rejects.toMatchObject({ code: "42501" });
    } finally { c.release(); }
    // Even the database owner cannot edit a posted document's amount.
    await expect(admin.query("UPDATE finance_documents SET total = 1 WHERE id = $1", [d.id])).rejects.toThrow();
  });

  it("nothing posts into a closed period", async () => {
    const id = j(await invoice("alice", "90")).id as string;
    await docAct("alice", id, "submit");
    await docAct("bob", id, "approve");
    const per = j(await get("owner", `/api/v1/ledger/periods?legalEntityId=${E1}`)).items[0];
    expect((await post("owner", `/api/v1/ledger/periods/${per.id}/status`, { version: per.version, status: "closed" })).statusCode).toBe(200);
    expect(code(await docAct("bob", id, "post"))).toBe("rule.ledger_period_closed");
    const per2 = j(await get("owner", `/api/v1/ledger/periods?legalEntityId=${E1}`)).items[0];
    expect((await post("owner", `/api/v1/ledger/periods/${per2.id}/status`, { version: per2.version, status: "open", reason: "late invoice" })).statusCode).toBe(200);
    expect(j(await docAct("bob", id, "post")).status).toBe("posted");
  });

  it("an application's saved price becomes a draft invoice once, for someone allowed to see it", async () => {
    const cand = j(await post("owner", "/api/v1/candidates", { legalEntityId: E1, givenNames: "Arta", familyName: "Kola" })).id;
    const appId = (await admin.query("INSERT INTO employer_applications (legal_entity_id, candidate_id, employer_id, position, submitted_by) VALUES ($1,$2,$3,'Welder',$4) RETURNING id",
      [E1, cand, party.employer, ids.owner])).rows[0].id;
    const body = { applicationId: appId, side: "sale", accountId: acc.income };
    expect(code(await post("bob", "/api/v1/finance/documents/from-price", body))).toBe("rule.finance_no_price");
    await admin.query(`INSERT INTO price_agreements (legal_entity_id, application_id, agency_id, employer_id, priced_on, sale_state, sale_amount, sale_currency,
      cost_state, cost_amount, cost_currency, created_by) VALUES ($1,$2,$3,$4,$5,'priced',1500,'EUR','paid',300,'EUR',$6)`,
      [E1, appId, party.agency, party.employer, today, ids.owner]);
    expect((await post("alice", "/api/v1/finance/documents/from-price", body)).statusCode).toBe(403); // cannot see the sale price
    expect((await post("bob", "/api/v1/finance/documents/from-price", { ...body, side: "cost", accountId: acc.expense })).statusCode).toBe(403);
    const r = await post("bob", "/api/v1/finance/documents/from-price", body);
    expect(r.statusCode).toBe(201);
    expect(j(r)).toMatchObject({ kind: "sales_invoice", status: "draft", total: "1500.00", currency: "EUR", applicationId: appId, party: { kind: "agency", id: party.agency } });
    expect(j(r).memo).toContain("Welder");
    expect(code(await post("bob", "/api/v1/finance/documents/from-price", body))).toBe("rule.finance_already_invoiced");
    // Once the draft is discarded the price can be invoiced again.
    expect((await docAct("bob", j(r).id, "discard")).statusCode).toBe(200);
    expect((await post("bob", "/api/v1/finance/documents/from-price", body)).statusCode).toBe(201);
    // With no account given, the first income or expense account is used.
    const cost = await post("owner", "/api/v1/finance/documents/from-price", { applicationId: appId, side: "cost" });
    expect(j(cost).lines[0].account.id).toBe(acc.expense);
    expect(j(cost)).toMatchObject({ kind: "supplier_bill", side: "payable", total: "300.00", party: { kind: "employer", id: party.employer } });
  });
});
