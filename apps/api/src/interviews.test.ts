import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Interviews and employer documents on an employer request (blueprint §09, T22, T23) on a real PostgreSQL, as the app role.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_interviews";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: interviews and employer documents", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // owner holds *:*; alice records requests on her candidates; bob has the same rights but sees none of alice's candidates;
  // plain sees alice's candidates (assigned) but holds no request permission.
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), plain: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", bob: "", plain: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object, key: string = randomUUID()) =>
    app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": key }), payload: body });
  const get = (who: Who, url: string) => app.inject({ url, headers: h(who) });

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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, `${k}@as.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string, kind: string) =>
      admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,$3)", [u, p, kind]);
    await grant(ids.owner, "*:*", "all");
    for (const u of [ids.alice, ids.bob]) {
      for (const p of ["candidate:view", "candidate:create"]) await grant(u, p, "created");
      for (const p of ["employer_request:view", "employer_request:create", "employer_request:update", "employer:view", "employer:create", "interview:manage", "employer_document:upload"]) await grant(u, p, "all");
    }
    await grant(ids.alice, "employer_document:review", "all");
    await grant(ids.plain, "candidate:view", "all");

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@as.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  const cand = async (who: Who = "alice") =>
    j(await post(who, "/api/v1/candidates", { legalEntityId: E1, givenNames: "Arta", familyName: `Kola ${randomUUID().slice(0, 4)}` })).id as string;
  const employer = async (name: string) =>
    j(await post("alice", "/api/v1/employers", { legalEntityId: E1, name: `${name} ${randomUUID().slice(0, 4)}` })).id as string;
  const request = (who: Who, employerId: string, candidateId: string, extra: object = {}) =>
    post(who, "/api/v1/employer-requests", { employerId, candidateId, contactName: "Ana HR", channel: "email", comment: "Strong fit", ...extra });
  const decide = (who: Who, id: string, version: number, action: string, extra: object = {}) =>
    post(who, `/api/v1/employer-requests/${id}/decision`, { version, action, ...extra });

  const approved = async () => {
    const c = await cand(); const e = await employer("Hotel Riviera");
    const r = j(await request("alice", e, c));
    const a = j(await decide("owner", r.id, r.version, "approve", { reservationDays: 30 }));
    expect(a.state).toBe("approved");
    return { c, e, r: a };
  };
  const propose = (who: Who, requestId: string, body: object) =>
    post(who, `/api/v1/employer-requests/${requestId}/interviews`, { method: "video", place: "https://meet.example/x", interviewer: "Ana HR", ...body });
  const act = (who: Who, id: string, version: number, action: string, reason?: string) =>
    post(who, `/api/v1/interviews/${id}/state`, { version, action, ...(reason ? { reason } : {}) });
  const upload = (who: Who, requestId: string, kind: string, bytes: Buffer, fileName = "file.pdf") =>
    app.inject({ method: "POST", url: `/api/v1/employer-requests/${requestId}/documents?kind=${kind}&fileName=${encodeURIComponent(fileName)}`,
                 headers: h(who, { "content-type": "application/octet-stream" }), payload: bytes });
  const pdf = (body: string) => Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Type /Catalog ${body} >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`, "latin1");
  const year = new Date().getUTCFullYear() + 1;

  it("an interview may be proposed before approval but confirmed only after it; times keep their zone (T22)", async () => {
    const c = await cand(); const e = await employer("Hotel Drini");
    const r = j(await request("alice", e, c));
    // winter: Tirana is UTC+1; summer (after the last Sunday of March): UTC+2
    const p = await propose("alice", r.id, { localStart: `${year}-01-15T10:00`, durationMin: 45 });
    expect(p.statusCode).toBe(201);
    const iv = j(p);
    expect(iv).toMatchObject({ state: "proposed", timezone: "Europe/Tirane", localStart: `${year}-01-15T10:00`, durationMin: 45, requestState: "pending" });
    expect(new Date(iv.startsAt).toISOString()).toBe(`${year}-01-15T09:00:00.000Z`);
    const summer = j(await propose("alice", r.id, { localStart: `${year}-07-15T10:00` }));
    expect(new Date(summer.startsAt).toISOString()).toBe(`${year}-07-15T08:00:00.000Z`);
    const ny = j(await propose("alice", r.id, { localStart: `${year}-02-01T10:00`, timezone: "America/New_York" }));
    expect(new Date(ny.startsAt).toISOString()).toBe(`${year}-02-01T15:00:00.000Z`);
    expect(j(await propose("alice", r.id, { localStart: `${year}-02-02T10:00`, timezone: "Mars/Olympus" })).error.code).toBe("rule.interview_timezone");
    expect(j(await propose("alice", r.id, { localStart: "2020-02-02T10:00" })).error.code).toBe("rule.interview_past");
    // no early confirmation: the office has not approved
    expect(j(await act("alice", iv.id, iv.version, "confirm")).error.code).toBe("rule.interview_not_approved");
    // someone without interview rights, and someone who cannot see the candidate
    expect((await propose("plain", r.id, { localStart: `${year}-03-01T10:00` })).statusCode).toBe(404);
    expect((await propose("bob", r.id, { localStart: `${year}-03-01T10:00` })).statusCode).toBe(404);
    expect((await get("bob", `/api/v1/employer-requests/${r.id}/interviews`)).statusCode).toBe(404);
    // the office approves; now it can be confirmed
    const a = j(await decide("owner", r.id, r.version, "approve", { reservationDays: 30 }));
    const conf = j(await act("alice", iv.id, iv.version, "confirm"));
    expect(conf).toMatchObject({ state: "confirmed", requestState: "approved", version: iv.version + 1 });
    expect(j(await act("alice", iv.id, iv.version, "cancel", "late")).error.code).toBe("conflict.version");
    // completion before the start is refused; cancelling needs a reason
    expect(j(await act("alice", iv.id, conf.version, "complete")).error.code).toBe("rule.interview_not_started");
    expect(j(await act("alice", iv.id, conf.version, "cancel")).error.code).toBe("rule.interview_reason");
    const hist = j(await get("alice", `/api/v1/interviews/${iv.id}/history`)).items;
    expect(hist.map((x: any) => x.to)).toEqual(["proposed", "confirmed"]);
    expect(hist[1]).toMatchObject({ from: "proposed", actor: "alice" });
    // listed for the office and on the request
    expect(j(await get("owner", "/api/v1/interviews")).items.map((x: any) => x.id)).toEqual(expect.arrayContaining([iv.id, summer.id]));
    expect(j(await get("alice", `/api/v1/employer-requests/${a.id}/interviews`)).items).toHaveLength(3);
  });

  it("overlapping interviews of one candidate are refused unless the owner records an exception", async () => {
    const c = await cand(); const e1 = await employer("Hotel A"); const e2 = await employer("Hotel B");
    const r1 = j(await request("alice", e1, c)); const r2 = j(await request("alice", e2, c));
    const first = j(await propose("alice", r1.id, { localStart: `${year}-04-10T10:00`, durationMin: 60 }));
    const clash = await propose("alice", r2.id, { localStart: `${year}-04-10T10:30` });
    expect(clash.statusCode).toBe(409);
    expect(j(clash).error).toMatchObject({ code: "rule.interview_conflict", conflictMinutes: 60 });
    expect(j(clash).error.conflictEmployer).toMatch(/^Hotel A/);
    // the same moment expressed in another zone is still the same moment
    expect(j(await propose("alice", r2.id, { localStart: `${year}-04-10T04:30`, timezone: "America/New_York" })).error.code)
      .toBe("rule.interview_conflict");
    expect((await propose("alice", r2.id, { localStart: `${year}-04-10T10:30`, overrideReason: "Same hotel group" })).statusCode).toBe(403);
    const ok = await propose("owner", r2.id, { localStart: `${year}-04-10T10:30`, overrideReason: "Same hotel group" });
    expect(ok.statusCode).toBe(201);
    expect(j(ok).conflictOverride).toBe("Same hotel group");
    // right after the first one ends is fine; a cancelled interview no longer blocks
    expect((await propose("alice", r2.id, { localStart: `${year}-04-10T11:00`, durationMin: 20 })).statusCode).toBe(201); // back to back
    expect(j(await act("alice", first.id, first.version, "cancel", "Employer cancelled")).state).toBe("cancelled");
    const resched = await post("alice", `/api/v1/interviews/${j(ok).id}/reschedule`,
      { version: j(ok).version, localStart: `${year}-04-12T09:00`, reason: "Candidate asked" });
    expect(j(resched)).toMatchObject({ state: "proposed", localStart: `${year}-04-12T09:00`, stateReason: "Candidate asked", conflictOverride: null });
    expect(j(await post("alice", `/api/v1/interviews/${j(ok).id}/reschedule`,
      { version: j(resched).version, localStart: `${year}-04-12T09:00` })).error).toBeDefined();
  });

  it("employer documents: only on an approved request, new versions, blocked files never open, review never moves the request (T23)", async () => {
    const c = await cand(); const e = await employer("Hotel Butrint");
    const pending = j(await request("alice", e, c));
    expect(j(await upload("alice", pending.id, "contract", pdf(""))).error.code).toBe("rule.document_no_access");
    const r = j(await decide("owner", pending.id, pending.version, "approve", { reservationDays: 30 }));

    const v1 = await upload("bob", r.id, "contract", pdf(""), "../../etc/Contract Arta.exe");
    expect(v1.statusCode).toBe(404); // bob cannot see alice's candidate
    const a1 = await upload("alice", r.id, "contract", pdf(""), "../../etc/Contract \u0001Arta.exe");
    expect(a1.statusCode).toBe(201);
    expect(j(a1)).toMatchObject({ kind: "contract", versionNo: 1, supersedes: null, fileName: "Contract Arta.pdf", contentType: "application/pdf",
                                  scanState: "passed", reviewState: "pending", uploadedByName: "alice" });
    const a2 = j(await upload("alice", r.id, "contract", pdf("/Pages 2 0 R")));
    expect(a2).toMatchObject({ versionNo: 2, supersedes: j(a1).id });
    // the type comes from the bytes: text renamed to .pdf is refused
    expect(j(await upload("alice", r.id, "visa", Buffer.from("hello, not a pdf"), "visa.pdf")).error.code).toBe("document.unsupported_type");
    // active content is stored for the record but blocked: plain, #-escaped and hidden in a compressed stream
    const js = j(await upload("alice", r.id, "visa", pdf("/OpenAction << /S /JavaScript /JS (app.alert(1)) >>")));
    expect(js).toMatchObject({ scanState: "blocked", scanNote: "active content: /OpenAction" }); // shared check (pdf-active-content.ts) names the first active key
    const esc = j(await upload("alice", r.id, "visa", pdf("/OpenAction << /S /Java#53cript >>")));
    expect(esc.scanState).toBe("blocked");
    const z = deflateSync(Buffer.from("<< /Type /Action /S /Launch /F (cmd.exe) >>", "latin1"));
    const hidden = Buffer.concat([Buffer.from("%PDF-1.7\n5 0 obj\n<< /Length " + z.length + " /Filter /FlateDecode >>\nstream\n", "latin1"), z,
                                  Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1")]);
    expect(j(await upload("alice", r.id, "visa", hidden))).toMatchObject({ scanState: "blocked", scanNote: "active content: /Launch" });
    const dl = await get("alice", `/api/v1/employer-documents/${js.id}/content`);
    expect(dl.statusCode).toBe(409);
    expect(j(dl).error.code).toBe("rule.document_blocked");
    expect(j(await post("alice", `/api/v1/employer-documents/${js.id}/review`, { action: "accept" })).error.code).toBe("rule.document_blocked");

    // the review queue shows clean files waiting; bob may upload but not review
    expect(j(await get("owner", "/api/v1/employer-documents?review=pending")).items.map((x: any) => x.id))
      .toEqual(expect.arrayContaining([j(a1).id, a2.id]));
    expect((await post("bob", `/api/v1/employer-documents/${a2.id}/review`, { action: "accept" })).statusCode).toBe(404);
    expect(j(await post("alice", `/api/v1/employer-documents/${j(a1).id}/review`, { action: "reject" })).error.code).toBe("rule.document_reason");
    expect(j(await post("alice", `/api/v1/employer-documents/${j(a1).id}/review`, { action: "reject", reason: "Unsigned" })))
      .toMatchObject({ reviewState: "rejected", reviewReason: "Unsigned", reviewedByName: "alice" });
    expect(j(await post("alice", `/api/v1/employer-documents/${a2.id}/review`, { action: "accept" })).reviewState).toBe("accepted");
    expect(j(await post("alice", `/api/v1/employer-documents/${a2.id}/review`, { action: "reject", reason: "again" })).error.code)
      .toBe("rule.document_reviewed");
    // accepting a document never moves the request
    expect(j(await get("alice", `/api/v1/employer-requests?candidateId=${c}`)).items[0].state).toBe("approved");

    const file = await get("alice", `/api/v1/employer-documents/${a2.id}/content`);
    expect(file.statusCode).toBe(200);
    expect(file.headers["content-type"]).toBe("application/pdf");
    expect(file.headers["x-content-type-options"]).toBe("nosniff");
    expect(file.headers["content-disposition"]).toMatch(/^attachment; filename="file\.pdf"/);
    expect(file.rawPayload.equals(pdf("/Pages 2 0 R"))).toBe(true);
    const list = j(await get("alice", `/api/v1/employer-requests/${r.id}/documents`)).items;
    expect(list.filter((x: any) => x.kind === "contract").map((x: any) => x.versionNo)).toEqual([2, 1]);

    // once access is revoked nothing new can be added or confirmed, but the history stays inside
    await post("owner", `/api/v1/employer-requests/${r.id}/revoke`, { reason: "Employer stopped answering" });
    expect(j(await upload("alice", r.id, "contract", pdf(""))).error.code).toBe("rule.document_no_access");
    expect(j(await get("alice", `/api/v1/employer-requests/${r.id}/documents`)).items.length).toBe(list.length);
  });

  it("confirming is refused once access is revoked", async () => {
    const { r } = await approved();
    const iv = j(await propose("alice", r.id, { localStart: `${year}-05-05T10:00` }));
    await post("owner", `/api/v1/employer-requests/${r.id}/revoke`, {});
    expect(j(await act("alice", iv.id, iv.version, "confirm")).error.code).toBe("rule.interview_not_approved");
    expect(j(await act("alice", iv.id, iv.version, "cancel", "Access revoked")).state).toBe("cancelled");
  });

  it("the database refuses direct writes and never hands out a file's bytes directly", async () => {
    const { r } = await approved();
    const d = j(await upload("alice", r.id, "other", pdf("")));
    const c = await appPool.connect();
    try {
      for (const sql of [
        `UPDATE employer_documents SET review_state='accepted' WHERE id='${d.id}'`,
        `DELETE FROM employer_documents WHERE id='${d.id}'`,
        `SELECT data FROM employer_documents WHERE id='${d.id}'`,
        `INSERT INTO interviews (request_id, candidate_id, employer_id, starts_at, duration_min, method, created_by)
           SELECT id, candidate_id, employer_id, now() + interval '1 day', 30, 'video', created_by FROM employer_requests LIMIT 1`,
        `DELETE FROM interview_events`,
      ]) {
        await expect(c.query(sql)).rejects.toThrow(/permission denied/);
      }
    } finally { c.release(); }
    const root = new Client({ connectionString: withDb(adminUrl!, DB) });
    await root.connect();
    try {
      await expect(root.query(`UPDATE employer_documents SET data = '\\x00'::bytea, byte_size = 1 WHERE id = $1`, [d.id])).rejects.toThrow(/never rewritten/);
      await expect(root.query(`DELETE FROM employer_documents WHERE id = $1`, [d.id])).rejects.toThrow(/never deleted/);
    } finally { await root.end(); }
  });
});
