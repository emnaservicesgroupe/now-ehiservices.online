import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Bulk share to an employer: secret expiring link, hidden contacts, revoke, view log (item 9).
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_shares";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: candidate shares", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // alice shares her candidates; bob may share only candidates he created; carol only reads.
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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner) VALUES ($1,$2,$3,$4)", [id, `${k}@shares.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u, p]);
    await grant(ids.owner, "*:*");
    for (const p of ["candidate:view", "candidate:update", "candidate:create", "candidate:share", "employer:view", "employer:create"]) await grant(ids.alice, p);
    for (const p of ["candidate:view", "candidate:share"]) await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'created')", [ids.bob, p]);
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
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@shares.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  let c1 = "", c2 = "", emp = "", token = "", shareId = "";
  const anon = (url: string) => app.inject({ url });

  it("staff share chosen candidates with an employer; contacts are hidden by default and the link is shown once", async () => {
    const mk = async (n: string) => j(await post("alice", "/api/v1/candidates", { legalEntityId: E1, givenNames: n, familyName: `Rai ${randomUUID().slice(0, 6)}` })).id as string;
    c1 = await mk("Hari"); c2 = await mk("Gita");
    await post("alice", `/api/v1/candidates/${c1}/contacts`, { kind: "email", value: "hari@example.test" });
    await post("alice", `/api/v1/candidates/${c1}/contacts`, { kind: "whatsapp", value: "+977 980 111 2222" });
    await admin.query(`INSERT INTO candidate_photos (candidate_id, content_type, width, height, byte_size, sha256, data, uploaded_by, thumb)
      VALUES ($1,'image/png',10,10,3,repeat('c',64),'\\x010203',$2,'\\xffd8ffe0')`, [c1, ids.alice]);
    emp = j(await post("alice", "/api/v1/employers", { legalEntityId: E1, name: `Harbor ${randomUUID().slice(0, 4)}` })).id;
    const body = { legalEntityId: E1, employerId: emp, candidateIds: [c1, c2] };

    expect((await post("carol", "/api/v1/candidate-shares", body)).statusCode).toBe(403);
    expect((await post("bob", "/api/v1/candidate-shares", body)).statusCode).toBe(404);
    expect(code(await post("alice", "/api/v1/candidate-shares", { ...body, candidateIds: Array.from({ length: 21 }, () => randomUUID()) }))).toBe("validation.failed");
    expect(code(await post("alice", "/api/v1/candidate-shares", { ...body, days: 90 }))).toBe("validation.failed");
    expect((await post("alice", "/api/v1/candidate-shares", { ...body, candidateIds: [c1, randomUUID()] })).statusCode).toBe(404);

    // D-45: nobody goes into a link without that person's recorded consent for this employer
    const today = new Date().toISOString().slice(0, 10);
    const consent = (cand: string, extra: object = {}) => post("alice", `/api/v1/candidates/${cand}/consents`, { employerId: emp, givenOn: today, method: "signed_form", ...extra });
    expect((await consent(c1, { shareContacts: true })).statusCode).toBe(201);
    expect((await consent(c2)).statusCode).toBe(201);

    const r = await post("alice", "/api/v1/candidate-shares", { ...body, note: "Welders for March" });
    expect(r.statusCode).toBe(201);
    const s = j(r);
    expect(s).toMatchObject({ hideContacts: true, state: "active", views: 0, note: "Welders for March" });
    expect(s.candidates.map((c: any) => c.id)).toEqual([c1, c2]);
    expect(s.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    token = s.token; shareId = s.id;
    const listed = j(await get("alice", `/api/v1/candidate-shares?legalEntityId=${E1}`)).items;
    expect(listed).toHaveLength(1);
    expect(listed[0].token).toBeUndefined();
    const stored = (await admin.query("SELECT token_hash FROM candidate_shares WHERE id = $1", [shareId])).rows[0].token_hash;
    expect(stored).not.toContain(token);
  });

  it("the employer opens the link without logging in: profiles and photos, no e-mail or phone; every view is logged", async () => {
    const r = await anon(`/api/v1/public/shares/${token}`);
    expect(r.statusCode).toBe(200);
    const s = j(r);
    expect(s).toMatchObject({ company: "Test Entity", hideContacts: true, note: "Welders for March" });
    expect(s.candidates).toHaveLength(2);
    expect(s.candidates[0]).toMatchObject({ givenNames: "Hari", hasPhoto: true, contacts: null });
    expect(r.body).not.toContain("hari@example.test");
    // whole values only: a short digit run such as "980" can turn up by chance inside a random id
    for (const hidden of ["+977", "980 111 2222", "9801112222"]) expect(r.body).not.toContain(hidden);
    expect(r.headers["cache-control"]).toBe("no-store");
    const ph = await anon(`/api/v1/public/shares/${token}/photo/${c1}`);
    expect(ph.statusCode).toBe(200);
    expect(ph.headers["content-type"]).toBe("image/jpeg");
    expect((await anon(`/api/v1/public/shares/${token}/photo/${c2}`)).statusCode).toBe(404);
    expect((await anon(`/api/v1/public/shares/${token.slice(0, -2)}xx`)).statusCode).toBe(404);
    expect((await anon(`/api/v1/public/shares/${token}/photo/${randomUUID()}`)).statusCode).toBe(404);
    expect(j(await get("alice", `/api/v1/candidate-shares?legalEntityId=${E1}`)).items[0].views).toBe(1);
  });

  it("contacts are shown only when the sender chose so", async () => {
    const s = j(await post("alice", "/api/v1/candidate-shares", { legalEntityId: E1, employerId: emp, candidateIds: [c1], hideContacts: false, days: 3 }));
    const v = j(await anon(`/api/v1/public/shares/${s.token}`));
    expect(v.candidates[0].contacts.map((c: any) => c.value)).toEqual(expect.arrayContaining(["hari@example.test"]));
  });

  it("only the sender or the owner can revoke; a revoked link answers like an unknown one; history cannot be erased", async () => {
    expect((await post("bob", `/api/v1/candidate-shares/${shareId}/revoke`, {})).statusCode).toBe(404);
    expect(j(await get("bob", `/api/v1/candidate-shares?legalEntityId=${E1}`)).items).toHaveLength(0);
    expect(j(await get("owner", `/api/v1/candidate-shares?legalEntityId=${E1}`)).items).toHaveLength(2);
    expect((await post("alice", `/api/v1/candidate-shares/${shareId}/revoke`, {})).statusCode).toBe(200);
    expect((await anon(`/api/v1/public/shares/${token}`)).statusCode).toBe(404);
    expect((await anon(`/api/v1/public/shares/${token}/photo/${c1}`)).statusCode).toBe(404);
    expect(j(await get("alice", `/api/v1/candidate-shares?legalEntityId=${E1}`)).items.find((x: any) => x.id === shareId).state).toBe("revoked");
    await expect(admin.query("DELETE FROM candidate_share_items")).rejects.toThrow();
    await expect(admin.query("DELETE FROM candidate_share_views")).rejects.toThrow();
    await expect(admin.query("DELETE FROM candidate_shares")).rejects.toThrow();
  });

  it("employer portal: select a candidate from the link, follow it, and upload the contract once approved", async () => {
    const s = j(await post("alice", "/api/v1/candidate-shares", { legalEntityId: E1, employerId: emp, candidateIds: [c1, c2], days: 7 }));
    const k = s.token as string;
    const anonPost = (url: string, payload: object) => app.inject({ method: "POST", url, payload });
    const upload = (req: string, kind: string, data: Buffer) => app.inject({
      method: "POST", url: `/api/v1/public/shares/${k}/requests/${req}/documents?kind=${kind}&fileName=contract.pdf`,
      headers: { "content-type": "application/octet-stream" }, payload: data,
    });
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n");

    // Selecting makes a normal pending request; selecting again returns the same one.
    const sel = await anonPost(`/api/v1/public/shares/${k}/select`, { candidateId: c1, comment: "Start in March" });
    expect(sel.statusCode).toBe(201);
    const reqId = j(sel).id as string;
    expect(j(await anonPost(`/api/v1/public/shares/${k}/select`, { candidateId: c1 })).id).toBe(reqId);
    expect((await anonPost(`/api/v1/public/shares/${k}/select`, { candidateId: randomUUID() })).statusCode).toBe(404);
    expect((await anonPost(`/api/v1/public/shares/${k.slice(0, -2)}xx/select`, { candidateId: c1 })).statusCode).toBe(404);
    const row = (await admin.query("SELECT channel, state, comment, created_by FROM employer_requests WHERE id = $1", [reqId])).rows[0];
    expect(row).toMatchObject({ channel: "portal", state: "pending", comment: "Start in March", created_by: ids.alice });

    let mine = j(await anon(`/api/v1/public/shares/${k}/requests`)).items;
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ id: reqId, candidateId: c1, state: "pending", canUpload: false, documents: [] });

    // Nothing can be uploaded before the office approves.
    const early = await upload(reqId, "contract", pdf);
    expect(early.statusCode).toBe(409);
    expect(j(early).error.code).toBe("rule.document_no_access");

    expect((await post("owner", `/api/v1/employer-requests/${reqId}/decision`, { version: 1, action: "approve", reservationDays: 14 })).statusCode).toBe(200);
    mine = j(await anon(`/api/v1/public/shares/${k}/requests`)).items;
    expect(mine[0]).toMatchObject({ state: "approved", canUpload: true });

    expect((await upload(reqId, "contract", Buffer.from("not a document"))).statusCode).toBe(422);
    const up = await upload(reqId, "contract", pdf);
    expect(up.statusCode).toBe(201);
    expect(j(up).scan).toBe("passed");
    const again = await upload(reqId, "contract", pdf);
    expect(again.statusCode).toBe(201);
    mine = j(await anon(`/api/v1/public/shares/${k}/requests`)).items;
    expect(mine[0].documents.map((d: any) => [d.kind, d.version, d.review])).toEqual([["contract", 2, "pending"], ["contract", 1, "pending"]]);
    const doc = (await admin.query("SELECT uploaded_via, uploaded_by FROM employer_documents WHERE id = $1", [j(up).id])).rows[0];
    expect(doc).toMatchObject({ uploaded_via: "portal", uploaded_by: ids.alice });

    // Another employer's request can never be reached through this link.
    const other = j(await post("alice", "/api/v1/employers", { legalEntityId: E1, name: `Other ${randomUUID().slice(0, 4)}` })).id;
    expect((await post("alice", `/api/v1/candidates/${c2}/consents`, { employerId: other, givenOn: new Date().toISOString().slice(0, 10), method: "signed_form" })).statusCode).toBe(201);
    const s2 = j(await post("alice", "/api/v1/candidate-shares", { legalEntityId: E1, employerId: other, candidateIds: [c2] }));
    const otherReq = j(await anonPost(`/api/v1/public/shares/${s2.token}/select`, { candidateId: c2 })).id;
    expect((await upload(otherReq, "contract", pdf)).statusCode).toBe(404);

    // Once the link is revoked, the portal is closed.
    await post("alice", `/api/v1/candidate-shares/${s.id}/revoke`, {});
    expect((await anon(`/api/v1/public/shares/${k}/requests`)).statusCode).toBe(404);
    expect((await anonPost(`/api/v1/public/shares/${k}/select`, { candidateId: c2 })).statusCode).toBe(404);
    expect((await upload(reqId, "visa", pdf)).statusCode).toBe(404);
  });
});
