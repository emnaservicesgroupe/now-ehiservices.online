import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import sharp from "sharp";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";
import { assessPdf, cleanFileName, DocumentRejected, inspectDocument, PASSPORT_MAX_PAGES } from "./document-file";

const pdf = (extra = "") => Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog ${extra}>>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`, "latin1");
const jpg = (salt = 0) => sharp({ create: { width: 320, height: 420, channels: 3, background: { r: salt & 255, g: 80, b: 150 } } }).jpeg().toBuffer();
const png = () => sharp({ create: { width: 200, height: 200, channels: 3, background: { r: 10, g: 120, b: 60 } } }).png().toBuffer();
/** A JPEG whose header parses (so its size is readable) but whose picture cannot be decoded. */
const brokenJpeg = () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xa4, 0x01, 0x40, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0x07, 0xff, 0xd9]);
const why = async (b: Buffer) => inspectDocument(b).then(() => "accepted", (e) => (e instanceof DocumentRejected ? e.code : "other"));

describe("what counts as an acceptable document (decided from the bytes)", () => {
  it("accepts a plain PDF, a JPEG and a PNG", async () => {
    expect(await inspectDocument(pdf())).toEqual({ contentType: "application/pdf" });
    expect(await inspectDocument(await jpg())).toEqual({ contentType: "image/jpeg" });
    expect(await inspectDocument(await png())).toEqual({ contentType: "image/png" });
  });
  it("refuses empty files, other types, cut-off files and pictures that cannot be decoded", async () => {
    expect(await why(Buffer.alloc(0))).toBe("empty");
    for (const bad of [Buffer.from("MZ\x90\x00 an executable"), Buffer.from("GIF89a....."), Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), Buffer.from("PK\x03\x04 a zip"), Buffer.from("plain text")]) expect(await why(bad)).toBe("unsupported");
    expect(await why(pdf().subarray(0, 40))).toBe("broken"); // no %%EOF: cut off
    expect(await why(brokenJpeg())).toBe("broken");
  });
  it("refuses PDFs that can run code or carry files, including names hidden with # escapes", async () => {
    for (const extra of ["/JavaScript (app.alert(1)) ", "/JS (x) ", "/Launch /Win << >> ", "/EmbeddedFile ", "/OpenAction 2 0 R ", "/AA << >> ", "/RichMedia ", "/XFA ", "/J#61vaScript (x) "]) {
      expect(await why(pdf(extra)), extra).toBe("active_content");
    }
  });
  it("refuses an encrypted PDF, which would hide its contents from every check", async () => {
    expect(await why(pdf("/Encrypt 5 0 R "))).toBe("encrypted");
  });
  it("says only what the bytes show about a PDF: pages, an image, the producer, and that a scanner can never be proven", () => {
    const pages = (n: number, image: boolean) => Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n${Array.from({ length: n }, (_, i) => `${i + 2} 0 obj\n<< /Type /Page >>\nendobj\n`).join("")}${image ? "9 0 obj\n<< /Subtype /Image >>\nendobj\n" : ""}<< /Type /Pages /Count ${n} >>\n<< /Producer (Test Scanner App 1.0) >>\n%%EOF\n`, "latin1");
    const scanned = assessPdf(pages(2, true));
    expect(scanned).toMatchObject({ pages: 2, hasImage: true, producer: "Test Scanner App 1.0" });
    expect(scanned.flags).toEqual(["scanner_source_unverified"]);                 // never "verified", even for a plausible producer
    expect(assessPdf(pages(1, false)).flags).toEqual(["scanner_source_unverified", "no_image_detected"]);
    const packed = assessPdf(pdf());                                              // no page objects visible: pages are unknown, not guessed
    expect(packed.pages).toBeNull();
    expect(packed.flags).toContain("pages_unknown");
    expect(assessPdf(pages(7, true)).pages).toBe(7);                              // /Type /Pages is not counted as a page
    expect(assessPdf(Buffer.from("%PDF-1.4\n/Producer (a\u0000b\nc)\n%%EOF", "latin1")).producer).toBe("a b c");   // control characters cleaned
  });
  it("cleans file names: no path, quotes or control characters; never empty", () => {
    expect(cleanFileName("..\\..\\etc/passwd", "x.pdf")).toBe("passwd");
    expect(cleanFileName('a"b<c>:d*e?.pdf', "x.pdf")).toBe("abcde.pdf");
    expect(cleanFileName("\u0000\u0007.hidden\n.pdf", "x.pdf")).toBe("hidden.pdf");
    expect(cleanFileName("   ", "fallback.pdf")).toBe("fallback.pdf");
    expect(cleanFileName(undefined, "fallback.pdf")).toBe("fallback.pdf");
    expect(cleanFileName("ج".repeat(300) + ".pdf", "x").length).toBeLessThanOrEqual(200);
    expect(cleanFileName("جواز السفر.pdf", "x")).toBe("جواز السفر.pdf");
  });
});

const adminUrl = process.env["TEST_DATABASE_URL"];
const DB = "gb_test_documents";
const ORIGIN = "https://crm.test";
const PW = "Tr0ub4dor&3-correct-horse";
const withDb = (url: string, name: string, user?: string, pass?: string) => { const u = new URL(url); u.pathname = "/" + name; if (user) { u.username = user; u.password = pass ?? ""; } return u.toString(); };

describe.skipIf(!adminUrl)("candidate documents (API + database)", () => {
  let admin: Client, appPool: Pool, authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), dan: randomUUID(), carol: randomUUID(), rita: randomUUID() };
  const tok: Record<string, string> = {};
  const j = (r: { body: string }) => JSON.parse(r.body);
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
  let cand: string;
  const upload = (t: string, id: string, body: Buffer, qs = "kind=passport_scan&name=passport.pdf", type = "application/octet-stream") =>
    app.inject({ method: "POST", url: `/api/v1/candidates/${id}/documents?${qs}`, headers: { ...bearer(t), "content-type": type }, payload: body });
  const list = (t: string, id: string) => app.inject({ url: `/api/v1/candidates/${id}/documents`, headers: bearer(t) });
  const review = (t: string, docId: string, payload: object) => app.inject({ method: "POST", url: `/api/v1/documents/${docId}/review`, headers: bearer(t), payload });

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
    await admin.query("INSERT INTO legal_entities (id, name) VALUES ($1,'Test Entity')", [E1]);
    const hash = await hashPassword(PW);
    for (const [k, id, owner] of [["owner", ids.owner, true], ["alice", ids.alice, false], ["bob", ids.bob, false], ["dan", ids.dan, false], ["carol", ids.carol, false], ["rita", ids.rita, false]] as const) {
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, `${k}@gb.test`, k, owner]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string, scope: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,$3)", [u, p, scope]);
    await grant(ids.owner, "*:*", "all");
    for (const u of [ids.alice, ids.bob]) for (const p of ["candidate:view", "candidate:create", "candidate:update", "document:view", "document:upload"]) await grant(u, p, "created");
    await grant(ids.dan, "candidate:view", "all"); // sees the candidate, NOT its documents (e.g. an accountant)
    for (const p of ["candidate:view", "document:view"]) await grant(ids.carol, p, "all"); // may read documents, not add them
    for (const p of ["candidate:view", "document:view", "document:review"]) await grant(ids.rita, p, "all");

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    const keys = await generateKeyPair("EdDSA", { crv: "Ed25519" });
    app = await buildApp({
      appPool, authPool, jwt: keys, mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 7 * 86_400, refreshAbsoluteSec: 30 * 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids)) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: { "x-gb-csrf": "1", origin: ORIGIN }, payload: { email: `${k}@gb.test`, password: PW } });
      tok[k] = j(r).accessToken;
    }
    const c = await app.inject({ method: "POST", url: "/api/v1/candidates", headers: { ...bearer(tok["alice"]!), "idempotency-key": randomUUID() }, payload: { legalEntityId: E1, givenNames: "Mohammed", familyName: "Ben Salah", sex: "male" } });
    cand = j(c).id;
  }, 60_000);
  afterAll(async () => { await app?.close(); await appPool?.end(); await authPool?.end(); await admin?.end(); });

  it("stores versions: a new file adds a version, the same file again changes nothing, older versions stay", async () => {
    const a = await upload(tok["alice"]!, cand, pdf("/V 1 "), "kind=passport_scan&name=passport-v1.pdf&expiresOn=2031-05-20");
    expect(a.statusCode).toBe(201);
    expect(j(a)).toMatchObject({ kind: "passport_scan", version: 1, contentType: "application/pdf", originalName: "passport-v1.pdf" });
    const again = await upload(tok["alice"]!, cand, pdf("/V 1 "), "kind=passport_scan&name=passport-v1.pdf");
    expect(again.statusCode).toBe(200);
    expect(again.headers["idempotency-replayed"]).toBe("true");
    expect(j(again).id).toBe(j(a).id);
    const b = await upload(tok["alice"]!, cand, pdf("/V 2 "), "kind=passport_scan&name=passport-v2.pdf");
    expect(j(b)).toMatchObject({ version: 2 });
    const cv = await upload(tok["alice"]!, cand, await jpg(), "kind=cv&name=cv.jpg");
    expect(j(cv)).toMatchObject({ version: 1, contentType: "image/jpeg" });
    const items = j(await list(tok["alice"]!, cand)).items;
    expect(items.map((x: any) => `${x.kind}#${x.version}${x.isLatest ? "*" : ""}`)).toEqual(["cv#1*", "passport_scan#2*", "passport_scan#1"]);
    expect(items.find((x: any) => x.version === 1 && x.kind === "passport_scan")).toMatchObject({ expiresOn: "2031-05-20", originalName: "passport-v1.pdf" });
    expect(JSON.stringify(items)).not.toContain("data"); // the list never carries file contents
  });

  it("a passport is accepted only as a scanned PDF: a picture is refused whatever the file is called, other kinds still take pictures", async () => {
    const before = (await admin.query("SELECT count(*)::int AS n FROM candidate_documents WHERE candidate_id=$1 AND kind='passport_scan'", [cand])).rows[0].n;
    // a real PNG named like a PDF (the type is decided from the bytes, not the name)
    const disguised = await upload(tok["alice"]!, cand, await png(), "kind=passport_scan&name=passport.pdf");
    expect(disguised.statusCode).toBe(422);
    expect(j(disguised).error.code).toBe("document.passport_pdf_only");
    const plain = await upload(tok["alice"]!, cand, await png(), "kind=passport_scan&name=passport.png");
    expect(plain.statusCode).toBe(422);
    expect((await admin.query("SELECT count(*)::int AS n FROM candidate_documents WHERE candidate_id=$1 AND kind='passport_scan'", [cand])).rows[0].n).toBe(before);
    // the same picture is fine for a document that is not a passport
    expect((await upload(tok["alice"]!, cand, await png(), "kind=national_id&name=id-front.png")).statusCode).toBe(201);
    // and a PDF passport is accepted
    expect((await upload(tok["alice"]!, cand, pdf("/Passport PDF only "), "kind=passport_scan&name=scan.pdf")).statusCode).toBe(201);
  });

  it("two simultaneous uploads of the same kind get different version numbers", async () => {
    const [x, y] = await Promise.all([1, 2].map((n) => upload(tok["alice"]!, cand, pdf(`/Race ${n} `), "kind=diploma&name=d.pdf")));
    expect([x!.statusCode, y!.statusCode]).toEqual([201, 201]);
    expect([j(x!).version, j(y!).version].sort()).toEqual([1, 2]);
  });

  it("downloads the exact bytes as an attachment, never sniffed or cached, and records the download", async () => {
    const original = pdf("/Down 1 ");
    const up = j(await upload(tok["alice"]!, cand, original, `kind=other&name=${encodeURIComponent('جواز "السفر".pdf')}`));
    const r = await app.inject({ url: `/api/v1/documents/${up.id}`, headers: bearer(tok["alice"]!) });
    expect(r.statusCode).toBe(200);
    expect(Buffer.compare(r.rawPayload, original)).toBe(0);
    expect(r.headers["content-type"]).toBe("application/pdf");
    expect(String(r.headers["content-disposition"])).toMatch(/^attachment; filename="/);
    expect(String(r.headers["content-disposition"])).toContain("filename*=UTF-8''");
    expect(String(r.headers["content-disposition"]).split(";")[1]).not.toMatch(/"[^"]*"[^;]*"/); // no stray quote can end the header value early
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(r.headers["cache-control"])).toContain("no-store"); // the whole API sends no-store
    const ev = await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE action='candidate.document_downloaded' AND detail->>'documentId' = $1", [up.id]);
    expect(ev.rows[0].n).toBe(1);
  });

  it("refuses bad input: unknown kind, impossible expiry, wrong media type, scripts in PDFs, damaged files, oversize files", async () => {
    expect((await upload(tok["alice"]!, cand, pdf(), "kind=passport")).statusCode).toBe(422);
    expect((await upload(tok["alice"]!, cand, pdf(), "kind=cv&expiresOn=2031-02-30")).statusCode).toBe(422);
    expect((await upload(tok["alice"]!, cand, pdf(), "kind=cv&expiresOn=1949-12-31")).statusCode).toBe(422);
    expect((await upload(tok["alice"]!, cand, pdf(), "kind=cv&evil=1")).statusCode).toBe(422);
    expect((await upload(tok["alice"]!, cand, Buffer.from("{}"), "kind=cv", "application/json")).statusCode).toBe(415);
    expect((await upload(tok["alice"]!, cand, Buffer.from("MZ\x90\x00 not a document"), "kind=cv")).statusCode).toBe(415);
    const script = await upload(tok["alice"]!, cand, pdf("/JavaScript (x) "), "kind=cv");
    expect(script.statusCode).toBe(422);
    expect(script.body).toContain("document.active_content");
    expect((await upload(tok["alice"]!, cand, pdf().subarray(0, 30), "kind=cv")).statusCode).toBe(422);
    const huge = Buffer.concat([pdf(), Buffer.alloc(10 * 1024 * 1024 + 10, 0x20)]);
    expect((await upload(tok["alice"]!, cand, huge, "kind=cv")).statusCode).toBe(413);
    // only the one valid CV stored earlier remains: nothing of the above was stored
    const cvs = j(await list(tok["alice"]!, cand)).items.filter((x: any) => x.kind === "cv");
    expect(cvs.length).toBe(1);
  });

  it("who may do what: others' candidates stay hidden, document:view is separate from seeing the candidate, upload and review need their own permission, anonymous is refused", async () => {
    const doc = j(await list(tok["alice"]!, cand)).items[0];
    // Bob cannot see Alice's candidate at all.
    expect((await app.inject({ url: `/api/v1/documents/${doc.id}`, headers: bearer(tok["bob"]!) })).statusCode).toBe(404);
    expect(j(await list(tok["bob"]!, cand)).items).toEqual([]);
    expect((await upload(tok["bob"]!, cand, pdf("/Bob "))).statusCode).toBe(404);
    // Dan sees the candidate but holds no document permission: empty list, 404 on download, no upload.
    expect(j(await list(tok["dan"]!, cand)).items).toEqual([]);
    expect((await app.inject({ url: `/api/v1/documents/${doc.id}`, headers: bearer(tok["dan"]!) })).statusCode).toBe(404);
    expect((await upload(tok["dan"]!, cand, pdf("/Dan "))).statusCode).toBe(403);
    // Carol may read but not add.
    expect(j(await list(tok["carol"]!, cand)).items.length).toBeGreaterThan(3);
    expect((await app.inject({ url: `/api/v1/documents/${doc.id}`, headers: bearer(tok["carol"]!) })).statusCode).toBe(200);
    expect((await upload(tok["carol"]!, cand, pdf("/Carol "))).statusCode).toBe(403);
    expect((await review(tok["carol"]!, doc.id, { status: "verified" })).statusCode).toBe(403);
    // The owner can do everything; anonymous requests are refused.
    expect((await app.inject({ url: `/api/v1/documents/${doc.id}`, headers: bearer(tok["owner"]!) })).statusCode).toBe(200);
    expect((await app.inject({ url: `/api/v1/documents/${doc.id}` })).statusCode).toBe(401);
    expect((await app.inject({ url: `/api/v1/candidates/${cand}/documents` })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: `/api/v1/candidates/${cand}/documents?kind=cv`, headers: { "content-type": "application/octet-stream" }, payload: pdf("/Anon ") })).statusCode).toBe(401);
  });

  it("review: verified / needs review / rejected (a reason is required); the latest decision is the status and every decision is kept", async () => {
    const doc = j(await list(tok["alice"]!, cand)).items.find((x: any) => x.kind === "passport_scan" && x.isLatest);
    expect((await review(tok["rita"]!, doc.id, { status: "rejected" })).statusCode).toBe(422);
    expect((await review(tok["rita"]!, doc.id, { status: "rejected", note: "   " })).statusCode).toBe(422);
    expect((await review(tok["rita"]!, doc.id, { status: "maybe" })).statusCode).toBe(422);
    expect((await review(tok["alice"]!, doc.id, { status: "verified" })).statusCode).toBe(403); // may add documents, may not judge them
    expect((await review(tok["rita"]!, doc.id, { status: "rejected", note: "Photo page is cut off" })).statusCode).toBe(201);
    expect(j(await list(tok["alice"]!, cand)).items.find((x: any) => x.id === doc.id).review).toMatchObject({ status: "rejected", note: "Photo page is cut off" });
    expect((await review(tok["rita"]!, doc.id, { status: "verified" })).statusCode).toBe(201);
    expect(j(await list(tok["alice"]!, cand)).items.find((x: any) => x.id === doc.id).review).toMatchObject({ status: "verified", note: null });
    expect((await admin.query("SELECT count(*)::int AS n FROM candidate_document_reviews WHERE document_id=$1", [doc.id])).rows[0].n).toBe(2);
    expect((await review(tok["rita"]!, randomUUID(), { status: "verified" })).statusCode).toBe(404);
  });

  it("history cannot be rewritten, even straight against the database as the application role", async () => {
    const doc = j(await list(tok["alice"]!, cand)).items[0];
    const c = await appPool.connect();
    const attempt = async (sql: string, params: unknown[] = []) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.actor_id', $1, true)", [ids.owner]);
      try { await expect(c.query(sql, params)).rejects.toThrow(); } finally { await c.query("ROLLBACK"); }
    };
    try {
      await attempt("UPDATE candidate_documents SET original_name='x' WHERE id=$1", [doc.id]);
      await attempt("DELETE FROM candidate_documents WHERE id=$1", [doc.id]);
      await attempt("DELETE FROM candidate_document_reviews");
    } finally { c.release(); }
  });
  it("a passport scan with too many pages or encryption is refused; the stored version keeps its honest quality flags", async () => {
    const book = (n: number) => Buffer.from(`%PDF-1.4\n${Array.from({ length: n }, (_, i) => `${i + 1} 0 obj\n<< /Type /Page >>\nendobj\n`).join("")}9 0 obj\n<< /Subtype /Image >>\nendobj\n<< /Producer (Office Copier 3) >>\n%%EOF\n`, "latin1");
    const tooLong = await upload(tok["alice"]!, cand, book(PASSPORT_MAX_PAGES + 1), "kind=passport_scan&name=whole-file.pdf");
    expect(tooLong.statusCode).toBe(422);
    expect(j(tooLong).error.code).toBe("document.passport_too_many_pages");
    expect(j(await upload(tok["alice"]!, cand, pdf("/Encrypt 5 0 R "), "kind=cv&name=locked.pdf")).error.code).toBe("document.pdf_encrypted");
    expect((await upload(tok["alice"]!, cand, book(PASSPORT_MAX_PAGES + 1), "kind=cv&name=long-cv.pdf")).statusCode).toBe(201);   // the limit is for passports only
    const ok = await upload(tok["alice"]!, cand, book(2), "kind=passport_scan&name=two-pages.pdf");
    expect(ok.statusCode).toBe(201);
    const stored = j(await list(tok["alice"]!, cand)).items.find((x: any) => x.id === j(ok).id);
    expect(stored.quality).toEqual({ pages: 2, hasImage: true, producer: "Office Copier 3", flags: ["scanner_source_unverified"] });
    const photoLike = j(await list(tok["alice"]!, cand)).items.find((x: any) => x.contentType !== "application/pdf");
    if (photoLike) expect(photoLike.quality).toBeNull();                                // pictures carry no PDF assessment
  });
});
