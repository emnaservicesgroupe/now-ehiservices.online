import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// The double-entry ledger core (blueprint §13): balanced entries, maker-checker, gap-free numbers, closed periods,
// reversal instead of edits, and balances from posted lines only.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_ledger";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: ledger", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // alice prepares entries; bob approves, posts and reverses; carol only reads; plain has no ledger access.
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), carol: randomUUID(), plain: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", bob: "", carol: "", plain: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object) =>
    app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": randomUUID() }), payload: body });
  const patch = (who: Who, url: string, body: object) =>
    app.inject({ method: "PATCH", url, headers: h(who, { "idempotency-key": randomUUID() }), payload: body });
  const get = (who: Who, url: string) => app.inject({ url, headers: h(who) });
  const code = (r: { body: string }) => j(r).error?.code;

  const acc: Record<string, string> = {};
  let periodId = "";
  let agencyId = "";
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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, `${k}@lg.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u, p]);
    await grant(ids.owner, "*:*");
    for (const u of [ids.alice, ids.bob, ids.carol]) await grant(u, "ledger:view");
    await grant(ids.alice, "ledger:create");
    for (const p of ["ledger:create", "ledger:approve", "ledger:post", "ledger:reverse"]) await grant(ids.bob, p);
    // Owner-only permissions are refused even when granted to staff.
    await grant(ids.bob, "ledger:manage");
    await grant(ids.bob, "ledger:reopen");
    agencyId = (await admin.query("INSERT INTO agencies (legal_entity_id, name, country, creator_user_id) VALUES ($1,'Agency L','NP',$2) RETURNING id",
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
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@lg.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  const draft = (who: Who, ls: object[], date = today) =>
    post(who, "/api/v1/ledger/entries", { legalEntityId: E1, entryDate: date, memo: "Service fee", lines: ls });
  const fee = (amount = "1200.00", income = amount) => [
    { accountId: acc.receivable, debit: amount, currency: "EUR", partyKind: "agency", partyId: agencyId },
    { accountId: acc.income, credit: income, currency: "EUR" },
  ];
  const act = async (who: Who, id: string, action: string, reason?: string) => {
    const v = j(await get("owner", `/api/v1/ledger/entries/${id}`)).version;
    return post(who, `/api/v1/ledger/entries/${id}/action`, { version: v, action, ...(reason ? { reason } : {}) });
  };
  const postEntry = async (amount?: string) => {
    const id = j(await draft("alice", fee(amount))).id as string;
    expect((await act("alice", id, "submit")).statusCode).toBe(200);
    expect((await act("bob", id, "approve")).statusCode).toBe(200);
    const r = await act("bob", id, "post");
    expect(r.statusCode).toBe(200);
    return j(r);
  };

  it("only the owner sets up accounts and periods", async () => {
    const mk = (who: Who, c: string, name: string, kind: string) => post(who, "/api/v1/ledger/accounts", { legalEntityId: E1, code: c, name, kind });
    expect((await mk("bob", "1100", "Receivables", "asset")).statusCode).toBe(403);
    acc.receivable = j(await mk("owner", "1100", "Receivables", "asset")).id;
    acc.income = j(await mk("owner", "4000", "Service income", "income")).id;
    acc.bank = j(await mk("owner", "1000", "Bank", "asset")).id;
    expect(code(await mk("owner", "1100", "Again", "asset"))).toBe("rule.ledger_account_code");
    expect((await post("bob", "/api/v1/ledger/periods", { legalEntityId: E1, startsOn: `${month}-01`, endsOn: monthEnd })).statusCode).toBe(403);
    const p = await post("owner", "/api/v1/ledger/periods", { legalEntityId: E1, startsOn: `${month}-01`, endsOn: monthEnd });
    expect(p.statusCode).toBe(201);
    periodId = j(p).id;
    expect(code(await post("owner", "/api/v1/ledger/periods", { legalEntityId: E1, startsOn: today, endsOn: today }))).toBe("rule.ledger_period_overlap");
    expect(j(await get("carol", `/api/v1/ledger/accounts?legalEntityId=${E1}`)).items).toHaveLength(3);
    expect(j(await get("plain", `/api/v1/ledger/accounts?legalEntityId=${E1}`)).items).toEqual([]);
  });

  it("an entry must balance before it is submitted; one line is never enough", async () => {
    expect((await draft("carol", fee())).statusCode).toBe(403);
    expect((await draft("alice", [fee()[0]!])).statusCode).toBe(422);
    const bad = j(await draft("alice", fee("100", "90")));
    expect(bad).toMatchObject({ status: "draft", unbalancedCurrencies: ["EUR"] });
    expect(code(await act("alice", bad.id, "submit"))).toBe("rule.ledger_unbalanced");
    const fixed = j(await patch("alice", `/api/v1/ledger/entries/${bad.id}`, { version: bad.version, lines: fee("100") }));
    expect(fixed).toMatchObject({ unbalancedCurrencies: [] });
    expect((await act("alice", bad.id, "submit")).statusCode).toBe(200);
    // Once submitted, the lines are frozen.
    const now = j(await get("alice", `/api/v1/ledger/entries/${bad.id}`));
    expect(code(await patch("alice", `/api/v1/ledger/entries/${bad.id}`, { version: now.version, memo: "Changed" }))).toBe("rule.ledger_state");
    await act("alice", bad.id, "discard").then((r) => expect(code(r)).toBe("rule.ledger_state"));
    await act("bob", bad.id, "return", "Not needed");
    expect((await act("alice", bad.id, "discard")).statusCode).toBe(200);
  });

  it("the preparer never approves their own entry; returning needs a reason (maker-checker)", async () => {
    const e = j(await draft("bob", fee("50")));
    expect((await act("bob", e.id, "submit")).statusCode).toBe(200);
    expect(code(await act("bob", e.id, "approve"))).toBe("rule.ledger_self_approve");
    expect((await act("alice", e.id, "approve")).statusCode).toBe(403);
    const a = j(await draft("alice", fee("60")));
    await act("alice", a.id, "submit");
    expect(code(await act("bob", a.id, "return"))).toBe("rule.ledger_reason");
    expect(j(await act("bob", a.id, "return", "Wrong account"))).toMatchObject({ status: "draft", reason: "Wrong account" });
    // The owner may approve his own entry.
    const o = j(await draft("owner", fee("70")));
    await act("owner", o.id, "submit");
    expect((await act("owner", o.id, "approve")).statusCode).toBe(200);
    // Tidy up so the period can close later.
    await act("owner", e.id, "return", "Test done");
    await act("owner", o.id, "return", "Test done");
    for (const id of [e.id, a.id, o.id]) expect((await act("owner", id, "discard")).statusCode).toBe(200);
  });

  it("posting gives gap-free numbers, and a posted entry never changes", async () => {
    const a = await postEntry("10");
    const b = await postEntry("20");
    const n = (s: string) => Number(s.split("-").pop());
    expect(a.entryNo).toMatch(new RegExp(`^JE-${today.slice(0, 4)}-\\d{6}$`));
    expect(n(b.entryNo)).toBe(n(a.entryNo) + 1);
    expect(a).toMatchObject({ status: "posted", postedByName: "bob", approvedByName: "bob", createdByName: "alice" });
    // A discarded draft takes no number.
    const d = j(await draft("alice", fee("5")));
    expect((await act("alice", d.id, "discard")).statusCode).toBe(200);
    const c = await postEntry("30");
    expect(n(c.entryNo)).toBe(n(b.entryNo) + 1);
    expect(code(await patch("alice", `/api/v1/ledger/entries/${a.id}`, { version: a.version, memo: "Edited" }))).toBe("rule.ledger_state");
    expect(code(await act("alice", a.id, "discard"))).toBe("rule.ledger_state");
  });

  it("the database refuses direct writes, even by the app role", async () => {
    const pc = await appPool.connect();
    try {
      for (const sql of ["UPDATE journal_entries SET memo='x'", "DELETE FROM journal_lines", "INSERT INTO ledger_accounts (legal_entity_id, code, name, kind) VALUES ('" + E1 + "','9','x','asset')"]) {
        await pc.query("BEGIN");
        await pc.query("SELECT set_config('app.actor_id', $1, true)", [ids.owner]);
        await expect(pc.query(sql)).rejects.toThrow();
        await pc.query("ROLLBACK");
      }
    } finally { pc.release(); }
    // Even the database owner cannot change or delete a posted entry.
    const posted = (await admin.query("SELECT id FROM journal_entries WHERE status='posted' LIMIT 1")).rows[0].id;
    await expect(admin.query("UPDATE journal_entries SET memo='x' WHERE id=$1", [posted])).rejects.toThrow(/never change/);
    await expect(admin.query("DELETE FROM journal_entries WHERE id=$1", [posted])).rejects.toThrow(/never deleted/);
    await expect(admin.query("UPDATE journal_lines SET debit=debit+1 WHERE entry_id=$1", [posted])).rejects.toThrow(/only on a draft/);
  });

  it("a mistake is fixed by a reversal with a reason, never by an edit", async () => {
    const e = await postEntry("400");
    const url = `/api/v1/ledger/entries/${e.id}/reverse`;
    expect((await post("alice", url, { version: e.version, reason: "Wrong partner" })).statusCode).toBe(403);
    expect((await post("bob", url, { version: e.version, reason: "" })).statusCode).toBe(422);
    const r = await post("bob", url, { version: e.version, reason: "Wrong partner" });
    expect(r.statusCode).toBe(201);
    const rev = j(r);
    expect(rev).toMatchObject({ status: "posted", sourceType: "reversal", reversalOf: e.id });
    expect(rev.lines[0]).toMatchObject({ credit: "400.00", debit: "0.00" });
    const orig = j(await get("carol", `/api/v1/ledger/entries/${e.id}`));
    expect(orig).toMatchObject({ status: "reversed", reversedBy: rev.id });
    expect(code(await post("bob", url, { version: orig.version, reason: "Again" }))).toBe("rule.ledger_state");
  });

  it("the trial balance and partner balance count posted lines only", async () => {
    const tb = j(await get("carol", `/api/v1/ledger/trial-balance?legalEntityId=${E1}`));
    // Posted: 10 + 20 + 30; the 400 entry and its reversal cancel out. Drafts and discarded entries never count.
    const row = (c: string) => tb.items.find((x: any) => x.account.code === c);
    expect(row("1100")).toMatchObject({ currency: "EUR", debit: "460.00", credit: "400.00", balance: "60.00" });
    expect(row("4000")).toMatchObject({ currency: "EUR", balance: "60.00" });
    expect(row("1000")).toBeUndefined();
    expect(tb.totals).toEqual([{ currency: "EUR", debit: "860.00", credit: "860.00" }]);
    const pb = j(await get("carol", `/api/v1/ledger/party-balance?legalEntityId=${E1}&kind=agency&id=${agencyId}`));
    expect(pb.items).toEqual([{ currency: "EUR", debit: "460.00", credit: "400.00", balance: "60.00" }]);
    expect((await get("plain", `/api/v1/ledger/trial-balance?legalEntityId=${E1}`)).statusCode).toBe(403);
  });

  it("a closed period refuses posting; closing waits for pending entries; reopening is owner-only with a reason", async () => {
    const pending = j(await draft("alice", fee("15")));
    await act("alice", pending.id, "submit");
    const ver = async () => j(await get("owner", `/api/v1/ledger/periods?legalEntityId=${E1}`)).items.find((p: any) => p.id === periodId).version;
    const status = async (who: Who, s: string, reason?: string) =>
      post(who, `/api/v1/ledger/periods/${periodId}/status`, { version: await ver(), status: s, ...(reason ? { reason } : {}) });
    expect((await status("bob", "closed")).statusCode).toBe(403);
    expect(code(await status("owner", "closed"))).toBe("rule.ledger_period_pending");
    await act("bob", pending.id, "approve");
    expect(code(await status("owner", "closed"))).toBe("rule.ledger_period_pending");
    // A draft does not hold the close.
    await act("bob", pending.id, "return", "Next month");
    expect(j(await status("owner", "closed"))).toMatchObject({ status: "closed" });
    await act("alice", pending.id, "submit");
    await act("bob", pending.id, "approve");
    expect(code(await act("bob", pending.id, "post"))).toBe("rule.ledger_period_closed");
    expect((await status("bob", "open", "Late invoice")).statusCode).toBe(403);
    expect(code(await status("owner", "open"))).toBe("rule.ledger_reason");
    expect(j(await status("owner", "open", "Late invoice"))).toMatchObject({ status: "open" });
    expect((await act("bob", pending.id, "post")).statusCode).toBe(200);
    // A date with no period at all is refused too.
    const far = j(await draft("alice", fee("1"), "2001-01-15"));
    await act("alice", far.id, "submit");
    await act("bob", far.id, "approve");
    expect(code(await act("bob", far.id, "post"))).toBe("rule.ledger_no_period");
  });
});
