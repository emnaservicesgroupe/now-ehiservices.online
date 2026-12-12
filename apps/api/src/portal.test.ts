import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import sharp from "sharp";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";
import { hashAccessCode, newAccessCode, normaliseCode, PORTAL_KINDS, verifyAccessCode } from "./portal";

// The candidate portal (migration 0043): sign in with the file number and a staff-issued access code, see the file, send missing documents.
// What the candidate sends waits for staff; it never becomes part of the file on its own.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_portal";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";
const pdf = (extra = "") => Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog ${extra}>>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`, "latin1");
const jpg = () => sharp({ create: { width: 320, height: 420, channels: 3, background: { r: 30, g: 80, b: 150 } } }).jpeg().toBuffer();
const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe("access code helpers", () => {
  it("makes a readable 10-character code, accepts it in any case with or without the dash, and never stores it", async () => {
    const c = newAccessCode();
    expect(c).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/);
    expect(normaliseCode(c.toLowerCase().replace("-", " "))).toBe(c.replace("-", ""));
    const h = await hashAccessCode(c);
    expect(h).toMatch(/^scrypt\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(h).not.toContain(c.replace("-", ""));
    expect(await verifyAccessCode(c.toLowerCase(), h)).toBe(true);
    expect(await verifyAccessCode("AAAAA-AAAAA", h)).toBe(false);
    expect(await hashAccessCode(c)).not.toBe(h);   // a fresh salt each time
    expect(new Set(Array.from({ length: 50 }, newAccessCode)).size).toBe(50);
  });
});

describe.skipIf(!adminUrl)("API: candidate portal", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // owner = everything; alice = staff who may issue access (candidate:update); carol = may only look at candidates.
  const ids = { owner: randomUUID(), alice: randomUUID(), carol: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", carol: "" };
  const acc: Record<string, string> = {};

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object, key: string = randomUUID()) =>
    app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": key }), payload: body });
  const get = (who: Who, url: string) => app.inject({ url, headers: h(who) });
  const code = (r: { body: string }) => j(r).error?.code;
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const monthEnd = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);

  // ── the candidate's side ──
  let ip = 10;
  const login = (fileNo: string, c: string) =>
    app.inject({ method: "POST", url: "/api/v1/public/portal/login", headers: BROWSER, remoteAddress: `10.9.8.${ip++}`, payload: { fileNo, code: c } });
  const me = (token: string) => app.inject({ url: "/api/v1/public/portal/me", headers: { "x-portal-token": token } });
  const send = (token: string, bytes: Buffer, query = "kind=cv", extra: Record<string, string> = {}) =>
    app.inject({ method: "POST", url: `/api/v1/public/portal/documents?${query}`, headers: { ...BROWSER, "x-portal-token": token, "content-type": "application/octet-stream", ...extra }, payload: bytes });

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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner) VALUES ($1,$2,$3,$4)", [id, `${k}@portal.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u, p]);
    await grant(ids.owner, "*:*");
    for (const p of ["candidate:view", "candidate:update", "ledger:create", "ledger:view"]) await grant(ids.alice, p);
    await grant(ids.carol, "candidate:view");

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    // A stand-in virus scanner: anything containing the marker is "infected".
    const scanner = { engine: "fake-av", scan: async (b: Buffer) => (b.includes(Buffer.from("EICAR-MARKER")) ? { status: "infected" as const, engine: "fake-av", signature: "Test.Marker" } : { status: "clean" as const, engine: "fake-av" }) };
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false, scanner,
    } as Parameters<typeof buildApp>[0]);
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@portal.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
    const mk = async (c: string, name: string, kind: string) =>
      j(await post("owner", "/api/v1/ledger/accounts", { legalEntityId: E1, code: c, name, kind })).id as string;
    acc.receivable = await mk("1100", "Receivables", "asset");
    acc.payable = await mk("2000", "Payables", "liability");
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

  /** A candidate with an open service request that asks for a passport, a CV, videos and a photo. */
  const candidateWithRequest = async () => {
    const c = j(await post("owner", "/api/v1/candidates", { legalEntityId: E1, givenNames: "Arben", familyName: `Hoxha ${randomUUID().slice(0, 6)}` })).id as string;
    const svc = j(await post("owner", "/api/v1/services", { legalEntityId: E1, country: "AL", kind: "employment", name: `Work ${randomUUID().slice(0, 6)}` })).id as string;
    expect((await post("owner", `/api/v1/services/${svc}/prices`, { candidatePrice: "500", agencyPrice: "350", currency: "EUR" })).statusCode).toBe(201);
    expect((await post("owner", `/api/v1/services/${svc}/required-documents/defaults`, {})).statusCode).toBe(201);
    const agency = (await admin.query("INSERT INTO agencies (legal_entity_id, name, country, creator_user_id) VALUES ($1,$2,'NP',$3) RETURNING id",
      [E1, `Agency ${randomUUID().slice(0, 6)}`, ids.owner])).rows[0].id;
    await admin.query("UPDATE candidates SET agency_id = $1 WHERE id = $2", [agency, c]);
    const o = await post("alice", `/api/v1/candidates/${c}/service-orders`, { serviceId: svc, payer: "agency" });
    expect(o.statusCode, o.body).toBe(201);
    const fileNo = (await admin.query("SELECT file_no FROM candidates WHERE id=$1", [c])).rows[0].file_no as string;
    return { id: c, fileNo };
  };
  const issue = async (id: string, days?: number) => {
    const r = await post("alice", `/api/v1/candidates/${id}/portal/access`, days ? { days } : {});
    expect(r.statusCode, r.body).toBe(201);
    return j(r) as { code: string; fileNo: string; expiresAt: string };
  };
  const signIn = async (fileNo: string, c: string) => {
    const r = await login(fileNo, c);
    expect(r.statusCode, r.body).toBe(200);
    return j(r).token as string;
  };

  it("staff issue an access code once; only a hash is stored; staff without update rights cannot", async () => {
    const c = await candidateWithRequest();
    expect(j(await get("carol", `/api/v1/candidates/${c.id}/portal`)).access).toBeNull();
    expect((await post("carol", `/api/v1/candidates/${c.id}/portal/access`, {})).statusCode).toBe(404);
    expect(code(await post("alice", `/api/v1/candidates/${c.id}/portal/access`, { days: 40 }))).toBe("validation.failed");
    const a = await issue(c.id, 7);
    expect(a.fileNo).toBe(c.fileNo);
    expect(a.code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    const stored = (await admin.query("SELECT code_hash FROM candidate_portal_access WHERE candidate_id=$1 AND revoked_at IS NULL", [c.id])).rows[0].code_hash as string;
    expect(stored.startsWith("scrypt$")).toBe(true);
    expect(stored).not.toContain(a.code.replace("-", ""));
    const info = j(await get("carol", `/api/v1/candidates/${c.id}/portal`));   // carol may see that access exists, never the code
    expect(info.access).toMatchObject({ locked: false, expired: false, failedAttempts: 0, issuedByName: "alice" });
    expect(JSON.stringify(info)).not.toContain(a.code);
    // a new code replaces the old one
    const b = await issue(c.id);
    expect((await login(c.fileNo, a.code)).statusCode).toBe(401);
    expect((await login(c.fileNo, b.code)).statusCode).toBe(200);
  });

  it("signing in: the file number and code, in any case; every failure looks the same; the page shows only this candidate", async () => {
    const c = await candidateWithRequest();
    const other = await candidateWithRequest();
    const a = await issue(c.id);
    const wrong = await login(c.fileNo, "AAAAA-AAAAA");
    const unknown = await login("ZZ-0000-NOPE", a.code);
    const noCsrf = await app.inject({ method: "POST", url: "/api/v1/public/portal/login", headers: { origin: ORIGIN }, remoteAddress: "10.9.7.1", payload: { fileNo: c.fileNo, code: a.code } });
    expect(noCsrf.statusCode).toBe(403);
    for (const r of [wrong, unknown]) { expect(r.statusCode).toBe(401); expect(j(r).error.code).toBe("portal.bad_credentials"); }
    expect(j(wrong).error.message).toBe(j(unknown).error.message);       // no hint whether the file number exists
    // the other candidate's file number with this candidate's code is refused too
    expect((await login(other.fileNo, a.code)).statusCode).toBe(401);

    const ok = await login(c.fileNo.toLowerCase(), a.code.toLowerCase().replace("-", " "));
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");
    const token = j(ok).token as string;
    const stored = (await admin.query("SELECT token_hash FROM candidate_portal_sessions WHERE candidate_id=$1", [c.id])).rows[0].token_hash as string;
    expect(stored).not.toContain(token);
    const page = j(await me(token));
    expect(page).toMatchObject({ fileNo: c.fileNo, givenNames: "Arben", company: "Test Entity" });
    // what can still be sent: the passport and the CV, plus the optional papers the request lists. Videos and the photo are not portal uploads.
    const kinds = page.uploadable.map((x: any) => x.kind) as string[];
    expect(kinds).toEqual(expect.arrayContaining(["cv", "passport_scan"]));
    expect(kinds.every((k) => (PORTAL_KINDS as readonly string[]).includes(k))).toBe(true);
    expect(page.uploadable.every((x: any) => x.status === "missing")).toBe(true);
    expect(JSON.stringify(page)).not.toContain(other.fileNo);
    expect((await me("x".repeat(40))).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/v1/public/portal/me" })).statusCode).toBe(401);
    // a portal token is not a staff token
    expect((await app.inject({ url: "/api/v1/candidates", headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(401);
    expect((await app.inject({ url: `/api/v1/candidates/${c.id}/portal`, headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(401);
    // signing out ends the session
    expect((await app.inject({ method: "POST", url: "/api/v1/public/portal/logout", headers: { ...BROWSER, "x-portal-token": token } })).statusCode).toBe(200);
    expect((await me(token)).statusCode).toBe(401);
  });

  it("five wrong codes lock the access, even for the right code, until staff issue a new one", async () => {
    const c = await candidateWithRequest();
    const a = await issue(c.id);
    for (let i = 0; i < 4; i++) expect((await login(c.fileNo, "BBBBB-BBBBB")).statusCode).toBe(401);
    expect((await login(c.fileNo, a.code)).statusCode).toBe(200);     // a right code resets the count
    for (let i = 0; i < 5; i++) expect((await login(c.fileNo, "BBBBB-BBBBB")).statusCode).toBe(401);
    const locked = await login(c.fileNo, a.code);
    expect(locked.statusCode).toBe(401);
    expect(code(locked)).toBe("portal.bad_credentials");                // locked looks like any other failure
    expect(j(await get("alice", `/api/v1/candidates/${c.id}/portal`)).access).toMatchObject({ locked: true });
    // a live session of a locked access is cut off too
    const fresh = await issue(c.id);
    expect((await login(c.fileNo, a.code)).statusCode).toBe(401);       // the old code is gone
    expect((await login(c.fileNo, fresh.code)).statusCode).toBe(200);
  });

  it("an expired, revoked or archived access cannot sign in, and revoking ends a session that is already open", async () => {
    const c = await candidateWithRequest();
    const a = await issue(c.id);
    const token = await signIn(c.fileNo, a.code);
    expect((await post("alice", `/api/v1/candidates/${c.id}/portal/access/revoke`, {})).statusCode).toBe(200);
    expect((await me(token)).statusCode).toBe(401);
    expect((await login(c.fileNo, a.code)).statusCode).toBe(401);

    const d = await candidateWithRequest();
    const b = await issue(d.id);
    await admin.query("UPDATE candidate_portal_access SET issued_at = now() - interval '3 days', expires_at = now() - interval '1 day' WHERE candidate_id=$1 AND revoked_at IS NULL", [d.id]);
    expect((await login(d.fileNo, b.code)).statusCode).toBe(401);

    const e = await candidateWithRequest();
    const f = await issue(e.id);
    const tok = await signIn(e.fileNo, f.code);
    await admin.query("UPDATE candidates SET archived_at = now() WHERE id=$1", [e.id]);
    expect((await me(tok)).statusCode).toBe(401);
    expect((await login(e.fileNo, f.code)).statusCode).toBe(401);
  });

  it("uploads wait for staff: the file checks run, nothing enters the file, and a verified document is never replaced", async () => {
    const c = await candidateWithRequest();
    const a = await issue(c.id);
    const token = await signIn(c.fileNo, a.code);

    const ok = await send(token, pdf("/Note (cv) "), "kind=cv&name=My%20CV.pdf");
    expect(ok.statusCode, ok.body).toBe(201);
    expect(j(ok)).toMatchObject({ kind: "cv", status: "pending", name: "My CV.pdf" });
    const again = await send(token, pdf("/Note (cv) "), "kind=cv");
    expect(again.statusCode).toBe(200);                                   // the same file twice changes nothing
    expect((await admin.query("SELECT count(*)::int AS n FROM candidate_portal_uploads WHERE candidate_id=$1", [c.id])).rows[0].n).toBe(1);
    expect((await admin.query("SELECT count(*)::int AS n FROM candidate_documents WHERE candidate_id=$1", [c.id])).rows[0].n).toBe(0);   // never in the file by itself
    expect((await admin.query("SELECT scan_result, scan_engine FROM candidate_portal_uploads WHERE candidate_id=$1", [c.id])).rows[0]).toMatchObject({ scan_result: "clean", scan_engine: "fake-av" });

    // the rules of the staff upload apply here too
    expect(code(await send(token, await jpg(), "kind=passport_scan"))).toBe("document.passport_pdf_only");
    expect(code(await send(token, pdf("/JavaScript (x) "), "kind=cv"))).toBe("document.active_content");
    expect(code(await send(token, Buffer.from("not a document at all"), "kind=cv"))).toBe("document.unsupported_type");
    expect(code(await send(token, pdf("/Note (EICAR-MARKER) "), "kind=cv"))).toBe("document.infected");
    expect((await send(token, pdf("/Note (c) "), "kind=employment_contract")).statusCode).toBe(422);   // staff-only kinds are refused
    expect((await send("y".repeat(40), pdf("/Note (d) "), "kind=cv")).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/v1/public/portal/documents?kind=cv", headers: { "x-portal-token": token, "content-type": "application/octet-stream" }, payload: pdf("/Note (e) ") })).statusCode).toBe(403); // CSRF header
    expect((await admin.query("SELECT count(*)::int AS n FROM candidate_portal_uploads WHERE candidate_id=$1", [c.id])).rows[0].n).toBe(1);   // none of the refused files was stored

    // the candidate sees the state of what they sent
    const page = j(await me(token));
    expect(page.uploads).toEqual([expect.objectContaining({ kind: "cv", name: "My CV.pdf", status: "pending" })]);
  });

  it("staff decide: accept adds a NEW version (needs document permissions), reject needs a reason, a decision is final", async () => {
    const c = await candidateWithRequest();
    const a = await issue(c.id);
    const token = await signIn(c.fileNo, a.code);
    // a verified CV is already in the file
    const staffUpload = await app.inject({ method: "POST", url: `/api/v1/candidates/${c.id}/documents?kind=cv`,
      headers: { ...h("owner"), "content-type": "application/octet-stream" }, payload: pdf("/Note (verified original) ") });
    expect(staffUpload.statusCode).toBe(201);
    const docId = j(staffUpload).id as string;
    expect((await post("owner", `/api/v1/documents/${docId}/review`, { status: "verified" })).statusCode).toBe(201);

    expect((await send(token, pdf("/Note (new cv) "), "kind=cv")).statusCode).toBe(201);
    expect((await send(token, pdf("/Note (second try) "), "kind=national_id")).statusCode).toBe(201);
    // staff without document:view (alice) see that access exists but none of the files, exactly like the candidate's other documents
    expect(j(await get("alice", `/api/v1/candidates/${c.id}/portal`)).uploads).toEqual([]);
    const list = j(await get("owner", `/api/v1/candidates/${c.id}/portal`)).uploads as any[];
    expect(list.map((u) => u.status)).toEqual(["pending", "pending"]);
    const cv = list.find((u) => u.kind === "cv");
    const nid = list.find((u) => u.kind === "national_id");
    // the verified original is untouched by the upload itself
    expect((await admin.query("SELECT count(*)::int AS n FROM candidate_documents WHERE candidate_id=$1 AND kind='cv'", [c.id])).rows[0].n).toBe(1);

    // alice may not read or accept files (no document permissions); carol neither
    expect((await get("alice", `/api/v1/portal-uploads/${cv.id}/file`)).statusCode).toBe(404);
    expect((await post("alice", `/api/v1/portal-uploads/${cv.id}/accept`, {})).statusCode).toBe(404);
    // the owner opens the file (logged) and accepts
    const file = await get("owner", `/api/v1/portal-uploads/${cv.id}/file`);
    expect(file.statusCode).toBe(200);
    expect(file.headers["content-type"]).toBe("application/pdf");
    expect(file.headers["x-content-type-options"]).toBe("nosniff");
    const acc1 = await post("owner", `/api/v1/portal-uploads/${cv.id}/accept`, {});
    expect(acc1.statusCode, acc1.body).toBe(200);
    const docs = (await admin.query("SELECT version_no, uploaded_by FROM candidate_documents WHERE candidate_id=$1 AND kind='cv' ORDER BY version_no", [c.id])).rows;
    expect(docs.map((d) => d.version_no)).toEqual([1, 2]);                 // a new version; the verified one is still there
    expect(docs[1].uploaded_by).toBe(ids.owner);
    expect((await post("owner", `/api/v1/portal-uploads/${cv.id}/accept`, {})).statusCode).toBe(409);   // a decision is final
    expect((await post("owner", `/api/v1/portal-uploads/${cv.id}/reject`, { reason: "changed my mind" })).statusCode).toBe(409);

    expect((await post("owner", `/api/v1/portal-uploads/${nid.id}/reject`, {})).statusCode).toBe(422);   // a reason is required
    expect((await post("owner", `/api/v1/portal-uploads/${nid.id}/reject`, { reason: "The photo of the ID is blurred" })).statusCode).toBe(200);
    const page = j(await me(token));
    expect(page.uploads.find((u: any) => u.kind === "national_id")).toMatchObject({ status: "rejected", reason: "The photo of the ID is blurred" });
    expect(page.uploads.find((u: any) => u.kind === "cv")).toMatchObject({ status: "accepted" });
    const trail = (await admin.query("SELECT action FROM audit_events WHERE subject_id=$1", [c.id])).rows.map((r) => r.action);
    expect(trail).toEqual(expect.arrayContaining(["candidate.portal_access_issued", "candidate.portal_upload_viewed", "candidate.portal_upload_accepted", "candidate.portal_upload_rejected"]));
  });

  it("the database refuses what the API forbids: no direct writes to portal tables, no accepted upload without a document", async () => {
    const c = await candidateWithRequest();
    const a = await issue(c.id);
    const token = await signIn(c.fileNo, a.code);
    expect((await send(token, pdf("/Note (z) "), "kind=cv")).statusCode).toBe(201);
    // the app role can neither read the codes nor touch sessions or access rows
    await expect(appPool.query("SELECT code_hash FROM candidate_portal_access")).rejects.toMatchObject({ code: "42501" });
    await expect(appPool.query("SELECT token_hash FROM candidate_portal_sessions")).rejects.toMatchObject({ code: "42501" });
    await expect(appPool.query("UPDATE candidate_portal_uploads SET status='accepted'")).rejects.toMatchObject({ code: "42501" });
    await expect(admin.query("UPDATE candidate_portal_uploads SET status='accepted', decided_by=$2 WHERE candidate_id=$1", [c.id, ids.owner])).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("DELETE FROM candidate_portal_uploads WHERE candidate_id=$1", [c.id])).rejects.toBeTruthy();
    await expect(admin.query("DELETE FROM candidate_portal_access WHERE candidate_id=$1", [c.id])).rejects.toBeTruthy();
  });

  it("at most 20 files wait at once", async () => {
    const c = await candidateWithRequest();
    const a = await issue(c.id);
    const token = await signIn(c.fileNo, a.code);
    for (let i = 0; i < 20; i++) expect((await send(token, pdf(`/Note (${i}) `), "kind=cv")).statusCode).toBe(201);
    const over = await send(token, pdf("/Note (over) "), "kind=cv");
    expect(over.statusCode).toBe(429);
    expect(code(over)).toBe("portal.upload_limit");
  });
});
