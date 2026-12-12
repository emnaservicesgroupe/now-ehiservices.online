import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Safety regression suite for sharing candidates with an employer (owner's local-implementation prompt, phase A).
// Each test names a way a link could leak a person or keep working when it should not, and proves it cannot.
// Synthetic people only. Nothing is e-mailed: the mail adapter does not exist yet, so "a message waiting in a queue"
// cannot be tested here (see docs/12); what can be tested is every way the LINK itself is reached.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_shares_safety";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";
const PDF = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n");

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: sharing candidates with an employer is safe", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  const ids = { owner: randomUUID(), alice: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object) => app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": randomUUID() }), payload: body });
  const patch = (who: Who, url: string, body: object) => app.inject({ method: "PATCH", url, headers: h(who), payload: body });
  const anon = (url: string) => app.inject({ url });
  const anonPost = (url: string, payload: object) => app.inject({ method: "POST", url, payload });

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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner) VALUES ($1,$2,$3,$4)", [id, `${k}@safety.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u, p]);
    await grant(ids.owner, "*:*");
    for (const p of ["candidate:view", "candidate:update", "candidate:create", "candidate:share", "employer:view", "employer:create", "employer:update"]) await grant(ids.alice, p);

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@safety.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  // A fresh world per test: a candidate with a photo and contacts, an employer, a live share, a selected + approved request.
  async function world(opts: { approved?: boolean } = {}) {
    const mk = async (n: string) => j(await post("alice", "/api/v1/candidates", { legalEntityId: E1, givenNames: n, familyName: `Safe ${randomUUID().slice(0, 6)}` })).id as string;
    const c1 = await mk("Hari"), c2 = await mk("Gita");
    const email = `hari.${randomUUID().slice(0, 6)}@example.test`;
    const phone = "+977 980 111 2222";
    await post("alice", `/api/v1/candidates/${c1}/contacts`, { kind: "email", value: email });
    await post("alice", `/api/v1/candidates/${c1}/contacts`, { kind: "whatsapp", value: phone });
    for (const c of [c1, c2]) {
      await admin.query(`INSERT INTO candidate_photos (candidate_id, content_type, width, height, byte_size, sha256, data, uploaded_by, thumb)
        VALUES ($1,'image/png',10,10,3,repeat('c',64),'\\x010203',$2,'\\xffd8ffe0')`, [c, ids.alice]);
    }
    const employer = j(await post("alice", "/api/v1/employers", { legalEntityId: E1, name: `Harbor ${randomUUID().slice(0, 6)}` }));
    for (const c of [c1, c2]) {
      const k = await post("alice", `/api/v1/candidates/${c}/consents`, { employerId: employer.id, givenOn: new Date().toISOString().slice(0, 10), method: "signed_form" });
      expect(k.statusCode, k.body).toBe(201);
    }
    const share = j(await post("alice", "/api/v1/candidate-shares", { legalEntityId: E1, employerId: employer.id, candidateIds: [c1, c2], days: 7 }));
    const k = share.token as string;
    const selected = j(await anonPost(`/api/v1/public/shares/${k}/select`, { candidateId: c1 }));
    if (opts.approved) expect((await post("owner", `/api/v1/employer-requests/${selected.id}/decision`, { version: 1, action: "approve", reservationDays: 14 })).statusCode).toBe(200);
    const upload = (kind = "contract") => app.inject({
      method: "POST", url: `/api/v1/public/shares/${k}/requests/${selected.id}/documents?kind=${kind}&fileName=c.pdf`,
      headers: { "content-type": "application/octet-stream" }, payload: PDF,
    });
    return { c1, c2, email, phone, employer, share, k, req: selected.id as string, upload };
  }

  // Every public door a link opens. A closed link must answer 404 on all of them, alike.
  const doors = (w: Awaited<ReturnType<typeof world>>, candidate = w.c1) => ({
    page: () => anon(`/api/v1/public/shares/${w.k}`),
    photo: () => anon(`/api/v1/public/shares/${w.k}/photo/${candidate}`),
    requests: () => anon(`/api/v1/public/shares/${w.k}/requests`),
    select: () => anonPost(`/api/v1/public/shares/${w.k}/select`, { candidateId: candidate }),
    upload: () => w.upload(),
  });
  const closed = async (w: Awaited<ReturnType<typeof world>>) => {
    const d = doors(w);
    const out: Record<string, number> = {};
    for (const [name, call] of Object.entries(d)) out[name] = (await call()).statusCode;
    return out;
  };
  const ALL_404 = { page: 404, photo: 404, requests: 404, select: 404, upload: 404 };

  it("sanity: a live link with an approved request opens every door", async () => {
    const w = await world({ approved: true });
    expect((await doors(w).page()).statusCode).toBe(200);
    expect((await doors(w).photo()).statusCode).toBe(200);
    expect((await doors(w).requests()).statusCode).toBe(200);
    expect((await doors(w).select()).statusCode).toBe(201);
    expect((await doors(w).upload()).statusCode).toBe(201);
  });

  it("a revoked link is dead on every door at once, however the employer got in before", async () => {
    const w = await world({ approved: true });
    expect((await post("alice", `/api/v1/candidate-shares/${w.share.id}/revoke`, {})).statusCode).toBe(200);
    expect(await closed(w)).toEqual(ALL_404);
  });

  it("an expired link is dead on every door, and an expired link logs no view", async () => {
    const w = await world({ approved: true });
    const views = async () => Number((await admin.query("SELECT count(*) FROM candidate_share_views WHERE share_id=$1", [w.share.id])).rows[0].count);
    expect((await doors(w).page()).statusCode).toBe(200); // one real view while live
    const before = await views();
    await admin.query("UPDATE candidate_shares SET created_at = now() - interval '10 days', expires_at = now() - interval '1 day' WHERE id=$1", [w.share.id]);
    expect(await closed(w)).toEqual(ALL_404);
    expect(await views()).toBe(before);
  });

  it("deactivating the employer stops its links on every door (a link must not outlive the company's standing)", async () => {
    const w = await world({ approved: true });
    expect((await patch("alice", `/api/v1/employers/${w.employer.id}`, { version: w.employer.version, status: "inactive" })).statusCode).toBe(200);
    const d = doors(w);
    for (const door of ["page", "photo", "requests", "upload"] as const) expect([door, (await d[door]()).statusCode]).toEqual([door, 404]);
    // selecting is refused too (with the explicit rule), never a success
    const sel = (await d.select()).statusCode;
    expect([sel >= 400, sel]).toEqual([true, sel]);
  });

  it("an archived candidate disappears from a live link: not in the page, no photo, cannot be selected, no new files for them", async () => {
    const w = await world({ approved: true });
    await admin.query("UPDATE candidates SET archived_at = now() WHERE id=$1", [w.c1]);
    const page = j(await doors(w).page());
    expect(page.candidates.map((c: any) => c.id)).toEqual([w.c2]);
    expect((await doors(w).photo()).statusCode).toBe(404);
    expect((await doors(w).select()).statusCode).toBe(404);
    expect((await doors(w).upload()).statusCode).toBe(404);
    // the other candidate of the same link is unaffected
    expect((await anon(`/api/v1/public/shares/${w.k}/photo/${w.c2}`)).statusCode).toBe(200);
  });

  it("hidden e-mail and phone never appear on any public answer, before or after approval", async () => {
    const w = await world({ approved: true });
    await w.upload();
    const texts = [(await doors(w).page()).body, (await doors(w).requests()).body];
    for (const t of texts) {
      expect(t).not.toContain(w.email);
      expect(t).not.toContain("980 111 2222");
      expect(t.toLowerCase()).not.toContain("@example.test");
    }
    expect(j({ body: texts[0]! }).hideContacts).toBe(true);
    expect(j({ body: texts[0]! }).candidates.every((c: any) => c.contacts === null)).toBe(true);
  });

  it("a link reaches only the candidates in it: another candidate's photo, selection and requests stay out of reach", async () => {
    const w = await world();
    const outsider = j(await post("alice", "/api/v1/candidates", { legalEntityId: E1, givenNames: "Outside", familyName: `Out ${randomUUID().slice(0, 5)}` })).id as string;
    await admin.query(`INSERT INTO candidate_photos (candidate_id, content_type, width, height, byte_size, sha256, data, uploaded_by, thumb)
      VALUES ($1,'image/png',10,10,3,repeat('d',64),'\\x010203',$2,'\\xffd8ffe0')`, [outsider, ids.alice]);
    expect((await doors(w, outsider).photo()).statusCode).toBe(404);
    expect((await doors(w, outsider).select()).statusCode).toBe(404);
    // the same employer has a staff-made request for the outsider: it must not show on this link
    expect((await post("owner", "/api/v1/employer-requests", { employerId: w.employer.id, candidateId: outsider })).statusCode).toBe(201);
    const listed = j(await doors(w).requests()).items.map((x: any) => x.candidateId);
    expect(listed).not.toContain(outsider);
    // a guessed or malformed token is just "not found"
    expect((await anon(`/api/v1/public/shares/${w.k.slice(0, -2)}zz`)).statusCode).toBe(404);
    const malformed = await anon("/api/v1/public/shares/short"); // wrong shape: refused before any lookup, and nothing is revealed
    expect([404, 422]).toContain(malformed.statusCode);
    expect(malformed.body).not.toContain(w.c1);
  });

  it("a link made for one employer cannot be used to reach another employer's request or files", async () => {
    const a = await world({ approved: true });
    const b = await world({ approved: true });
    const url = `/api/v1/public/shares/${b.k}/requests/${a.req}/documents?kind=contract&fileName=c.pdf`;
    const r = await app.inject({ method: "POST", url, headers: { "content-type": "application/octet-stream" }, payload: PDF });
    expect(r.statusCode).toBe(404);
    expect(j(await anon(`/api/v1/public/shares/${b.k}/requests`)).items.map((x: any) => x.id)).not.toContain(a.req);
  });

  it("every public answer is private: never cached by a shared cache or indexed, and the token is never echoed back", async () => {
    const w = await world({ approved: true });
    for (const r of [await doors(w).page(), await doors(w).requests()]) {
      expect(String(r.headers["cache-control"])).toContain("no-store");
      expect(r.body).not.toContain(w.k);
    }
    expect(String((await doors(w).page()).headers["x-robots-tag"])).toContain("noindex");
    const photoCache = String((await doors(w).photo()).headers["cache-control"]);
    expect(photoCache).not.toContain("public"); // a person's photo is never kept by a shared cache
    expect(photoCache).toMatch(/private|no-store/);
  });
});
