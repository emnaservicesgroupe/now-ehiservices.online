import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Candidate tracking portal (item 12): a private link shows the candidate their procedure, money and missing documents.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_tracking";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: candidate tracking portal", () => {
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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner) VALUES ($1,$2,$3,$4)", [id, `${k}@track.test`, k, k === "owner"]);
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
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@track.test`, password: PW } });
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


  it("staff send a private link; the candidate sees the procedure, money and missing documents without logging in", async () => {
    const s = await service("Work Inside Albania");
    expect((await post("owner", `/api/v1/services/${s}/prices`, { candidatePrice: "500", agencyPrice: "350", currency: "EUR" })).statusCode).toBe(201);
    expect((await post("owner", `/api/v1/services/${s}/required-documents/defaults`, {})).statusCode).toBe(201);
    const c = await candidate();
    const o = j(await post("alice", `/api/v1/candidates/${c}/service-orders`, { serviceId: s, advance: advance("200") }));
    await confirm("bob", o.payments[0].id);
    await post("alice", `/api/v1/service-orders/${o.id}/payments`, advance("100"));   // recorded, not yet confirmed
    // A request paid by an agency: the candidate never sees that price.
    const s2 = await service("Seasonal work", "employment", "IT");
    expect((await post("owner", `/api/v1/services/${s2}/prices`, { candidatePrice: "900", agencyPrice: "700", currency: "EUR" })).statusCode).toBe(201);
    await admin.query("UPDATE candidates SET agency_id = $1 WHERE id = $2", [agency, c]);
    const o2 = await post("alice", `/api/v1/candidates/${c}/service-orders`, { serviceId: s2, payer: "agency" });
    expect(o2.statusCode, o2.body).toBe(201);
    await admin.query(`INSERT INTO candidate_photos (candidate_id, content_type, width, height, byte_size, sha256, data, uploaded_by)
      VALUES ($1,'image/png',10,10,3,repeat('b',64),'\\x010203',$2)`, [c, ids.alice]);

    expect((await get("alice", `/api/v1/candidates/${c}/tracking-link`)).statusCode).toBe(200);
    expect(j(await get("alice", `/api/v1/candidates/${c}/tracking-link`)).link).toBeNull();
    expect((await post("carol", `/api/v1/candidates/${c}/tracking-link`, {})).statusCode).toBe(404);
    expect(code(await post("alice", `/api/v1/candidates/${c}/tracking-link`, { days: 400 }))).toBe("validation.failed");
    const r1 = await post("alice", `/api/v1/candidates/${c}/tracking-link`, { days: 30 });
    expect(r1.statusCode).toBe(201);
    const first = j(r1).code as string;
    expect(first).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const stored = (await admin.query("SELECT token_hash FROM candidate_tracking_links WHERE candidate_id = $1", [c])).rows[0].token_hash;
    expect(stored).not.toContain(first);

    const anon = (u: string) => app.inject({ url: u });
    const v = await anon(`/api/v1/public/track/${first}`);
    expect(v.statusCode).toBe(200);
    expect(v.headers["cache-control"]).toBe("no-store");
    const t = j(v);
    expect(t).toMatchObject({ company: "Test Entity", givenNames: "Arben" });
    const al = t.services.find((x: any) => x.name === "Work Inside Albania");
    expect(al.money).toMatchObject({ price: 500, currency: "EUR", paid: 200, waiting: 100, remaining: 300, paidInFull: false });
    expect(al.documents.filter((d: any) => d.status === "missing" && !d.optional).map((d: any) => d.label))
      .toEqual(["Passport", "Work video", "CV in English", "Introduction video in English"]);
    expect(al.documents.find((d: any) => d.label === "Passport photo").status).toBe("received");
    const it2 = t.services.find((x: any) => x.name === "Seasonal work");
    expect(it2).toMatchObject({ paidBy: "agency", money: null });
    // The agency and supplier prices must not appear as any value. Compared as whole values, not as text, because a short digit
    // run such as "700" can turn up by chance inside a random id or a timestamp.
    const leafValues = (x: unknown): string[] => (x !== null && typeof x === "object" ? Object.values(x as object).flatMap(leafValues) : [String(x)]);
    const shown = leafValues(t);
    for (const hidden of ["700", "900", "350"]) expect(shown.filter((s) => s === hidden || s === `${hidden}.00`), `price ${hidden} must not be shown`).toEqual([]);
    expect(j(await get("carol", `/api/v1/candidates/${c}/tracking-link`)).link).toMatchObject({ views: 1, createdByName: "alice", expired: false });

    // A new link replaces the old one; revoking closes it; unknown links answer the same.
    const second = j(await post("alice", `/api/v1/candidates/${c}/tracking-link`, {})).code as string;
    expect((await anon(`/api/v1/public/track/${first}`)).statusCode).toBe(404);
    expect((await anon(`/api/v1/public/track/${second}`)).statusCode).toBe(200);
    expect(j(await get("alice", `/api/v1/candidates/${c}/tracking-link`)).link.views).toBe(1);
    expect((await post("alice", `/api/v1/candidates/${c}/tracking-link/revoke`, {})).statusCode).toBe(200);
    expect((await anon(`/api/v1/public/track/${second}`)).statusCode).toBe(404);
    expect((await anon(`/api/v1/public/track/${"x".repeat(32)}`)).statusCode).toBe(404);
    expect(j(await get("alice", `/api/v1/candidates/${c}/tracking-link`)).link).toBeNull();
    await expect(admin.query("DELETE FROM candidate_tracking_links")).rejects.toThrow();
    await expect(admin.query("DELETE FROM candidate_tracking_views")).rejects.toThrow();
  });

  it("safety: the page shows only a first name and file number (no surname, contacts, passport), and closes when the link expires or the person is archived", async () => {
    const c = await candidate();
    await post("alice", `/api/v1/candidates/${c}/contacts`, { kind: "email", value: "arben.private@example.test" });
    await post("alice", `/api/v1/candidates/${c}/contacts`, { kind: "whatsapp", value: "+355 69 777 8888" });
    const code1 = j(await post("alice", `/api/v1/candidates/${c}/tracking-link`, { days: 30 })).code as string;
    const anon = (u: string) => app.inject({ url: u });
    const views = async () => Number((await admin.query(
      "SELECT count(*) FROM candidate_tracking_views v JOIN candidate_tracking_links l ON l.id = v.link_id WHERE l.candidate_id = $1", [c])).rows[0].count);

    const live = await anon(`/api/v1/public/track/${code1}`);
    expect(live.statusCode).toBe(200);
    // exactly these fields and no others: a new field must be added here on purpose, never leak by accident
    expect(Object.keys(j(live)).sort()).toEqual(["applications", "company", "destinationCountry", "expiresAt", "fileNo", "givenNames", "services"]);
    for (const secret of ["Hoxha", "arben.private", "777 8888", "@example.test"]) expect(live.body).not.toContain(secret);
    const seen = await views();

    // expired: dead, and no view is logged for it
    await admin.query("UPDATE candidate_tracking_links SET created_at = now() - interval '40 days', expires_at = now() - interval '1 day' WHERE candidate_id = $1", [c]);
    expect((await anon(`/api/v1/public/track/${code1}`)).statusCode).toBe(404);
    expect(await views()).toBe(seen);

    // a fresh link works, then the person is archived: the same link is dead at once
    const code2 = j(await post("alice", `/api/v1/candidates/${c}/tracking-link`, { days: 30 })).code as string;
    expect((await anon(`/api/v1/public/track/${code2}`)).statusCode).toBe(200);
    const before = await views();
    await admin.query("UPDATE candidates SET archived_at = now() WHERE id = $1", [c]);
    expect((await anon(`/api/v1/public/track/${code2}`)).statusCode).toBe(404);
    expect(await views()).toBe(before);
  });
});
