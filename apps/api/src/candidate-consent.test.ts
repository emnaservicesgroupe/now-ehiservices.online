import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// D-45: a candidate's recorded consent to share their profile with one employer. No link without it, and it is asked for every time a link
// is used, so withdrawing it closes every door of that employer's links at once.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_consent";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";
const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};
const today = () => new Date().toISOString().slice(0, 10);
const daysFromToday = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

describe.skipIf(!adminUrl)("API: candidate consent to share (D-45)", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // owner: everything. alice: works with candidates and shares them. bob: sees only what he made, may not share. carol: sees all, shares nothing.
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), carol: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", bob: "", carol: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object = {}) => app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": randomUUID() }), payload: body });
  const get = (who: Who, url: string) => app.inject({ url, headers: h(who) });
  const anon = (url: string) => app.inject({ url });
  const anonPost = (url: string, body: object) => app.inject({ method: "POST", url, headers: { "x-gb-csrf": "1", origin: ORIGIN }, payload: body });
  const code = (r: { body: string }) => j(r).error?.code;

  const newCand = async (who: Who = "alice") =>
    j(await post(who, "/api/v1/candidates", { legalEntityId: E1, givenNames: "Hari", familyName: `Consent ${randomUUID().slice(0, 6)}` })).id as string;
  const newEmployer = async () => j(await post("alice", "/api/v1/employers", { legalEntityId: E1, name: `Harbor ${randomUUID().slice(0, 6)}` })).id as string;
  const record = (who: Who, cand: string, employerId: string, extra: object = {}) =>
    post(who, `/api/v1/candidates/${cand}/consents`, { employerId, givenOn: today(), method: "signed_form", ...extra });
  const share = (who: Who, employerId: string, candidateIds: string[], extra: object = {}) =>
    post(who, "/api/v1/candidate-shares", { legalEntityId: E1, employerId, candidateIds, days: 7, ...extra });
  const withPhoto = (cand: string) => admin.query(`INSERT INTO candidate_photos (candidate_id, content_type, width, height, byte_size, sha256, data, uploaded_by, thumb)
    VALUES ($1,'image/png',10,10,3,repeat('c',64),'\\x010203',$2,'\\xffd8ffe0')`, [cand, ids.alice]);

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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner) VALUES ($1,$2,$3,$4)", [id, `${k}@consent.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string, kind = "all") => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,$3)", [u, p, kind]);
    await grant(ids.owner, "*:*");
    for (const p of ["candidate:view", "candidate:update", "candidate:create", "candidate:share", "employer:view", "employer:create"]) await grant(ids.alice, p);
    for (const p of ["candidate:view", "candidate:create"]) await grant(ids.bob, p, "created");
    await grant(ids.bob, "employer:view");
    for (const p of ["candidate:view", "employer:view"]) await grant(ids.carol, p);

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@consent.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  it("a link cannot be made for someone who has not consented to THIS employer, and the answer names whose consent is missing", async () => {
    const [c1, c2] = [await newCand(), await newCand()];
    const [e1, e2] = [await newEmployer(), await newEmployer()];
    const none = await share("alice", e1, [c1, c2]);
    expect(none.statusCode).toBe(409);
    expect(code(none)).toBe("rule.consent_missing");
    expect(j(none).error.fileNos).toHaveLength(2);
    expect((await record("alice", c1, e1)).statusCode).toBe(201);
    const part = await share("alice", e1, [c1, c2]);       // c2 still has none: nobody is shared, not even c1
    expect(part.statusCode).toBe(409);
    expect(j(part).error.fileNos).toHaveLength(1);
    expect((await record("alice", c2, e2)).statusCode).toBe(201);   // a consent for ANOTHER employer does not count
    expect((await share("alice", e1, [c1, c2])).statusCode).toBe(409);
    expect((await record("alice", c2, e1)).statusCode).toBe(201);
    expect((await share("alice", e1, [c1, c2])).statusCode).toBe(201);
  });

  it("recording is checked: a real date in the past, a known method, one live consent per employer, and only by someone who may share", async () => {
    const c = await newCand(); const e = await newEmployer();
    expect(code(await record("alice", c, e, { givenOn: daysFromToday(2) }))).toBe("rule.consent_date");
    expect(code(await record("alice", c, e, { method: "telepathy" }))).toBe("validation.failed");
    expect(code(await record("alice", c, e, { expiresOn: daysFromToday(-3) }))).toBe("rule.consent_expiry");
    expect((await record("alice", c, e)).statusCode).toBe(201);
    expect(code(await record("alice", c, e))).toBe("rule.consent_exists");
    const c2 = await newCand("bob");
    expect((await record("carol", c, e)).statusCode).toBe(403);          // sees the file, may not share it
    expect((await record("bob", c2, e)).statusCode).toBe(403);           // sees his own file, but sharing is not his right
    expect((await record("bob", c, e)).statusCode).toBe(404);            // cannot see Alice's file at all
  });

  it("the page, the photo and the contact details follow the SCOPE of the consent", async () => {
    const c = await newCand(); const e = await newEmployer();
    await withPhoto(c);
    await post("alice", `/api/v1/candidates/${c}/contacts`, { kind: "email", value: "hari.consent@example.test" });
    expect((await record("alice", c, e, { sharePhoto: false, shareContacts: false })).statusCode).toBe(201);
    const s = j(await share("alice", e, [c], { hideContacts: false }));
    let page = j(await anon(`/api/v1/public/shares/${s.token}`)).candidates[0];
    expect(page.hasPhoto).toBe(false);
    expect(page.contacts).toBeNull();                                      // the sender asked to show them, the consent does not allow it
    expect((await anon(`/api/v1/public/shares/${s.token}/photo/${c}`)).statusCode).toBe(404);
    // widen the scope: withdraw and record again with photo and contacts
    const first = j(await get("alice", `/api/v1/candidates/${c}/consents`)).items[0];
    expect((await post("alice", `/api/v1/candidates/${c}/consents/${first.id}/withdraw`, { reason: "candidate widened it" })).statusCode).toBe(200);
    expect((await record("alice", c, e, { sharePhoto: true, shareContacts: true })).statusCode).toBe(201);
    page = j(await anon(`/api/v1/public/shares/${s.token}`)).candidates[0];
    expect(page.hasPhoto).toBe(true);
    expect(page.contacts.map((x: any) => x.value)).toContain("hari.consent@example.test");
    expect((await anon(`/api/v1/public/shares/${s.token}/photo/${c}`)).statusCode).toBe(200);
    // no identity-document data on the page, ever: exactly this fixed set of fields (the passport's validity date is the only passport-related one)
    expect(Object.keys(page).sort()).toEqual(["age", "contacts", "destinationCountry", "familyName", "fileNo", "givenNames", "hasPhoto", "id", "nationality", "passportValidUntil", "profession", "sex"]);
  });

  it("withdrawing closes every door of every live link at once, and ends approved access", async () => {
    const c = await newCand(); const e = await newEmployer();
    await withPhoto(c);
    const consent = j(await record("alice", c, e));
    const s = j(await share("alice", e, [c]));
    const k = s.token as string;
    const sel = await anonPost(`/api/v1/public/shares/${k}/select`, { candidateId: c });
    expect(sel.statusCode).toBe(201);
    const reqId = j(sel).id as string;
    expect((await post("owner", `/api/v1/employer-requests/${reqId}/decision`, { version: 1, action: "approve", reservationDays: 14 })).statusCode).toBe(200);
    expect(j(await anon(`/api/v1/public/shares/${k}/requests`)).items).toHaveLength(1);

    expect((await post("carol", `/api/v1/candidates/${c}/consents/${consent.id}/withdraw`, { reason: "not allowed" })).statusCode).toBe(403);
    expect(code(await post("alice", `/api/v1/candidates/${c}/consents/${consent.id}/withdraw`, { reason: "x" }))).toBe("validation.failed");
    const w = await post("alice", `/api/v1/candidates/${c}/consents/${consent.id}/withdraw`, { reason: "the candidate changed their mind" });
    expect(w.statusCode, w.body).toBe(200);
    expect(j(w)).toMatchObject({ state: "withdrawn", withdrawalReason: "the candidate changed their mind" });

    expect(j(await anon(`/api/v1/public/shares/${k}`)).candidates).toHaveLength(0);                        // page
    expect((await anon(`/api/v1/public/shares/${k}/photo/${c}`)).statusCode).toBe(404);                    // photo
    expect(j(await anon(`/api/v1/public/shares/${k}/requests`)).items).toHaveLength(0);                    // requests
    expect((await anonPost(`/api/v1/public/shares/${k}/select`, { candidateId: c })).statusCode).toBe(404); // selection
    const up = await app.inject({ method: "POST", url: `/api/v1/public/shares/${k}/requests/${reqId}/documents?kind=contract`, headers: { "x-gb-csrf": "1", origin: ORIGIN, "content-type": "application/octet-stream" }, payload: Buffer.from("%PDF-1.4\n%%EOF\n") });
    expect(up.statusCode).toBe(404);                                                                         // upload
    const state = (await admin.query("SELECT state FROM employer_requests WHERE id=$1", [reqId])).rows[0].state;
    expect(state).toBe("revoked");                                                                           // approved access ended with it
    expect((await admin.query("SELECT count(*)::int AS n FROM employer_access_grants WHERE request_id=$1 AND revoked_at IS NULL", [reqId])).rows[0].n).toBe(0);
    // the record stays, with who and why; a repeat changes nothing; a new link now needs a new consent
    const list = j(await get("alice", `/api/v1/candidates/${c}/consents`)).items;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ state: "withdrawn", withdrawnByName: "alice" });
    expect((await post("alice", `/api/v1/candidates/${c}/consents/${consent.id}/withdraw`, { reason: "again" })).statusCode).toBe(200);
    expect(code(await share("alice", e, [c]))).toBe("rule.consent_missing");
  });

  it("a request that is still waiting also disappears from the employer's list when consent is withdrawn", async () => {
    const c = await newCand(); const e = await newEmployer();
    const consent = j(await record("alice", c, e));
    const k = j(await share("alice", e, [c])).token as string;
    expect((await anonPost(`/api/v1/public/shares/${k}/select`, { candidateId: c })).statusCode).toBe(201);
    expect(j(await anon(`/api/v1/public/shares/${k}/requests`)).items).toHaveLength(1);   // pending, not approved: nothing was revoked by the withdrawal
    expect((await post("alice", `/api/v1/candidates/${c}/consents/${consent.id}/withdraw`, { reason: "withdrawn while pending" })).statusCode).toBe(200);
    expect(j(await anon(`/api/v1/public/shares/${k}/requests`)).items).toHaveLength(0);
  });

  it("an expired consent counts as none, on the live link too", async () => {
    const c = await newCand(); const e = await newEmployer();
    const consent = j(await record("alice", c, e, { expiresOn: daysFromToday(5) }));
    const s = j(await share("alice", e, [c]));
    expect(j(await anon(`/api/v1/public/shares/${s.token}`)).candidates).toHaveLength(1);
    await admin.query("ALTER TABLE candidate_consents DISABLE TRIGGER candidate_consents_guard");
    await admin.query("UPDATE candidate_consents SET expires_on = current_date - 1, given_on = current_date - 30 WHERE id=$1", [consent.id]);
    await admin.query("ALTER TABLE candidate_consents ENABLE TRIGGER candidate_consents_guard");
    expect(j(await anon(`/api/v1/public/shares/${s.token}`)).candidates).toHaveLength(0);
    expect(code(await share("alice", e, [c]))).toBe("rule.consent_missing");
    expect((await record("alice", c, e)).statusCode).toBe(201);              // an expired one does not block a fresh consent
    expect(j(await anon(`/api/v1/public/shares/${s.token}`)).candidates).toHaveLength(1);
  });

  it("consent records cannot be edited or deleted, even by the table owner, except to withdraw once", async () => {
    const c = await newCand(); const e = await newEmployer();
    const consent = j(await record("alice", c, e));
    await expect(admin.query("UPDATE candidate_consents SET share_contacts = true WHERE id=$1", [consent.id])).rejects.toThrow();
    await expect(admin.query("DELETE FROM candidate_consents WHERE id=$1", [consent.id])).rejects.toThrow();
    // the application role has no write access to the table at all
    const app2 = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login") });
    await expect(app2.query("DELETE FROM candidate_consents WHERE id=$1", [consent.id])).rejects.toThrow();
    await expect(app2.query("UPDATE candidate_consents SET share_contacts = true WHERE id=$1", [consent.id])).rejects.toThrow();
    await app2.end();
  });

  it("who recorded and withdrew it is kept in the audit trail without the note or the reason", async () => {
    const c = await newCand(); const e = await newEmployer();
    const consent = j(await record("alice", c, e, { note: "SECRETNOTE signed on paper" }));
    await post("alice", `/api/v1/candidates/${c}/consents/${consent.id}/withdraw`, { reason: "SECRETREASON" });
    const rows = (await admin.query("SELECT action, detail::text AS d FROM audit_events WHERE subject_id=$1 AND action LIKE 'candidate.consent_%' ORDER BY id", [c])).rows;
    expect(rows.map((r) => r.action)).toEqual(["candidate.consent_recorded", "candidate.consent_withdrawn"]);
    for (const r of rows) { expect(r.d).not.toContain("SECRETNOTE"); expect(r.d).not.toContain("SECRETREASON"); }
  });
});
