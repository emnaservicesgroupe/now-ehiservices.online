import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import sharp from "sharp";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";
import { EICAR, standInScanner } from "./document-services";
import { requirementsFor } from "./application-rules";

// The public application form: draft, documents, server-side completeness, landing in the staff inbox, staff access.
// Synthetic people only; no mail is sent.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_applications";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";
const pdf = (extra = "") => Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog ${extra}>>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`, "latin1");
const png = (g = 120) => sharp({ create: { width: 200, height: 260, channels: 3, background: { r: 10, g, b: 60 } } }).png().toBuffer();
const jpg = () => sharp({ create: { width: 320, height: 420, channels: 3, background: { r: 30, g: 80, b: 150 } } }).jpeg().toBuffer();

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: public application form", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  const ids = { owner: randomUUID(), carol: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", carol: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const code = (r: { body: string }) => j(r).error?.code;
  const get = (who: Who, url: string) => app.inject({ url, headers: { authorization: `Bearer ${tokens[who]}` } });
  const anonGet = (url: string) => app.inject({ url });
  const anonPost = (url: string, payload: object, headers: Record<string, string> = BROWSER) => app.inject({ method: "POST", url, headers, payload });
  const anonPut = (url: string, payload: object, headers: Record<string, string> = BROWSER) => app.inject({ method: "PUT", url, headers, payload });
  const upload = (c: string, kind: string, body: Buffer, name = "file") => app.inject({
    method: "PUT", url: `/api/v1/public/application-drafts/${c}/documents?kind=${kind}&name=${name}`,
    headers: { ...BROWSER, "content-type": "application/octet-stream" }, payload: body,
  });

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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner) VALUES ($1,$2,$3,$4)", [id, `${k}@apply.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'*:*','all')", [ids.owner]);
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'candidate:view','all')", [ids.carol]); // may use the CRM, but not the inbox

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
      scanner: standInScanner,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@apply.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  const start = async (route = "albania_abroad", locale = "en") => {
    const r = await anonPost("/api/v1/public/application-drafts", { route, locale });
    expect(r.statusCode).toBe(201);
    return j(r).code as string;
  };
  const complete = (over: Record<string, unknown> = {}) => ({
    givenNames: "Samir", familyName: `Test ${randomUUID().slice(0, 5)}`, dateOfBirth: "1990-04-12", sex: "male", nationality: "TN", residenceCountry: "TN",
    phone: "+216 20 123 456", email: `samir.${randomUUID().slice(0, 6)}@example.test`, profession: "Welder", yearsExperience: 6,
    fatherGivenNames: "Ahmed", motherGivenNames: "Fatma", ...over,
  });
  const fill = async (c: string, data: Record<string, unknown>) => anonPut(`/api/v1/public/application-drafts/${c}`, { data });

  it("dates and phone numbers typed in Arabic, Persian or Hindi digits are stored as ISO dates and Western digits; an uncertain date is refused", async () => {
    const c = await start();
    const r = await fill(c, { dateOfBirth: "١٥/٠٣/١٩٩٠", phone: "+٣٥٥ ٦٨ ٤٤٥ ١٥٢٧" });
    expect(r.statusCode).toBe(200);
    const saved = (await admin.query("SELECT data FROM application_drafts WHERE token_hash = encode(sha256($1::bytea),'hex')", [c])).rows[0].data;
    expect(saved.dateOfBirth).toBe("1990-03-15");
    expect(saved.phone).toBe("+355 68 445 1527");
    expect((await fill(c, { dateOfBirth: "15/03/90" })).statusCode).toBe(422);          // a two-digit year is never guessed
    expect((await fill(c, { dateOfBirth: "31/02/1990" })).statusCode).toBe(422);        // not a date
    expect((await fill(c, { dateOfBirth: "03/04/1990" })).statusCode).toBe(200);        // day first: the 3rd of April
    expect((await admin.query("SELECT data FROM application_drafts WHERE token_hash = encode(sha256($1::bytea),'hex')", [c])).rows[0].data.dateOfBirth).toBe("1990-04-03");
  });

  it("tells the form what each route needs: the same list the server enforces", async () => {
    const al = j(await anonGet("/api/v1/public/application-requirements?route=albania_abroad"));
    expect(al).toEqual(JSON.parse(JSON.stringify(requirementsFor("albania_abroad"))));
    const req = (r: any, k: string) => r.fields.find((f: any) => f.name === k)?.required;
    expect(req(al, "fatherGivenNames")).toBe(true);
    expect(al.documents.find((d: any) => d.kind === "passport_scan")).toMatchObject({ required: true, accepts: ["pdf"] });
    expect(al.documents.find((d: any) => d.kind === "photo")).toMatchObject({ required: true, accepts: ["jpg", "png"] });
    const ca = j(await anonGet("/api/v1/public/application-requirements?route=canada_job_search"));
    expect(ca.documents.filter((d: any) => d.required).map((d: any) => d.kind)).toEqual(["cv"]); // no immigration papers for a first job search
    expect(req(ca, "cvLanguage")).toBe(true);
    const tv = j(await anonGet("/api/v1/public/application-requirements?route=tourist_visa"));
    expect(req(tv, "destinationCountry")).toBe(true);
    expect(tv.documents.filter((d: any) => d.required).map((d: any) => d.kind)).toEqual(["passport_scan"]);
    expect((await anonGet("/api/v1/public/application-requirements?route=nonsense")).statusCode).toBe(422);
  });

  it("starts a draft: the code is shown once, only its hash is stored, writes need the browser header", async () => {
    expect((await anonPost("/api/v1/public/application-drafts", { route: "romania" }, {})).statusCode).toBe(403);
    expect((await anonPost("/api/v1/public/application-drafts", { route: "romania" }, { "x-gb-csrf": "1", origin: "https://evil.test" })).statusCode).toBe(403);
    expect((await anonPost("/api/v1/public/application-drafts", { route: "moon" })).statusCode).toBe(422);
    const r = await anonPost("/api/v1/public/application-drafts", { route: "romania", locale: "ar" });
    expect(r.statusCode).toBe(201);
    expect(String(r.headers["cache-control"])).toContain("no-store");
    const c = j(r).code as string;
    expect(c).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const rows = (await admin.query("SELECT token_hash, route, locale, status FROM application_drafts ORDER BY created_at DESC LIMIT 1")).rows[0];
    expect(rows).toMatchObject({ route: "romania", locale: "ar", status: "draft" });
    expect(rows.token_hash).not.toContain(c);
    const view = await anonGet(`/api/v1/public/application-drafts/${c}`);
    expect(view.statusCode).toBe(200);
    expect(String(view.headers["x-robots-tag"])).toContain("noindex");
    expect(j(view).reference).toMatch(/^APP-[0-9A-F]{8}$/);
  });

  it("saves and resumes: partial answers are kept, odd answers are refused, a wrong code is just not found", async () => {
    const c = await start();
    expect((await fill(c, { givenNames: "Samir", dateOfBirth: "1990-04-12", nationality: "TN" })).statusCode).toBe(200);
    expect(j(await anonGet(`/api/v1/public/application-drafts/${c}`)).data).toEqual({ givenNames: "Samir", dateOfBirth: "1990-04-12", nationality: "TN" });
    expect((await fill(c, { givenNames: "Samir", familyName: "" })).statusCode).toBe(200); // blank = not answered
    expect(j(await anonGet(`/api/v1/public/application-drafts/${c}`)).data).toEqual({ givenNames: "Samir" });
    for (const bad of [{ dateOfBirth: "1990-02-31" }, { nationality: "Tunisia" }, { email: "nope" }, { phone: "abc" }, { isAdmin: true }, { yearsExperience: 99 }]) {
      expect((await fill(c, bad)).statusCode, JSON.stringify(bad)).toBe(422);
    }
    expect((await anonGet(`/api/v1/public/application-drafts/${"x".repeat(32)}`)).statusCode).toBe(404);
    expect((await fill("y".repeat(32), { givenNames: "A" })).statusCode).toBe(404);
  });

  it("the server refuses to submit an incomplete application and says exactly what is missing; nothing reaches the inbox", async () => {
    const c = await start("albania_abroad");
    await fill(c, { givenNames: "Samir", familyName: "Partial", nationality: "TN" });
    const before = Number((await admin.query("SELECT count(*) FROM inquiries")).rows[0].count);
    const r = await anonPost(`/api/v1/public/application-drafts/${c}/submit`, { consent: true });
    expect(r.statusCode).toBe(422);
    expect(code(r)).toBe("application.incomplete");
    const m = j(r).error.missing;
    expect(m.fields).toEqual(expect.arrayContaining(["dateOfBirth", "residenceCountry", "phone", "email", "profession", "fatherGivenNames", "motherGivenNames"]));
    expect(m.documents).toEqual(["passport_scan", "cv", "photo"]);
    expect(Number((await admin.query("SELECT count(*) FROM inquiries")).rows[0].count)).toBe(before);
    // consent is mandatory too
    expect((await anonPost(`/api/v1/public/application-drafts/${c}/submit`, { consent: false })).statusCode).toBe(422);
    // working age only
    const d = await start();
    await fill(d, complete({ dateOfBirth: "2015-01-01" }));
    for (const [kind, body] of [["passport_scan", pdf("/A 1 ")], ["cv", pdf("/B 1 ")], ["photo", await jpg()]] as const) expect((await upload(d, kind, body)).statusCode).toBe(201);
    const young = await anonPost(`/api/v1/public/application-drafts/${d}/submit`, { consent: true });
    expect(j(young).error.missing.invalid).toEqual(["dateOfBirth"]);
  });

  it("file rules: a passport is a scanned PDF only, a photo is a picture, scripts and viruses are refused, the type comes from the bytes", async () => {
    const c = await start();
    const rejected = async (kind: string, body: Buffer, status: number, expected: string) => {
      const r = await upload(c, kind, body);
      expect([r.statusCode, code(r)], `${kind}`).toEqual([status, expected]);
    };
    await rejected("passport_scan", await png(), 422, "document.passport_pdf_only");          // a picture, however it is named
    await rejected("photo", pdf("/P 1 "), 422, "document.photo_image_only");
    await rejected("cv", Buffer.from("just text"), 415, "document.unsupported_type");
    await rejected("cv", pdf("/JavaScript (app.alert(1)) "), 422, "document.active_content");
    await rejected("cv", Buffer.concat([pdf("/V 1 "), Buffer.from(EICAR, "latin1")]), 422, "document.infected");
    expect((await app.inject({ method: "PUT", url: `/api/v1/public/application-drafts/${c}/documents?kind=cv`, headers: { ...BROWSER, "content-type": "application/octet-stream" }, payload: Buffer.alloc(0) })).statusCode).toBe(415);
    expect((await app.inject({ method: "PUT", url: `/api/v1/public/application-drafts/${c}/documents?kind=cv`, headers: { "content-type": "application/octet-stream" }, payload: pdf() })).statusCode).toBe(403);
    expect((await upload(c, "weapon", pdf())).statusCode).toBe(422);
    expect((await upload("z".repeat(32), "cv", pdf())).statusCode).toBe(404);
    expect(Number((await admin.query("SELECT count(*) FROM application_documents WHERE draft_id = (SELECT id FROM application_drafts ORDER BY created_at DESC LIMIT 1)")).rows[0].count)).toBe(0);
    // good ones go in; the same file again changes nothing; a new file of the same kind replaces the old one; one can be removed
    const ok = await upload(c, "passport_scan", pdf("/Pass 1 "), "my passport.pdf");
    expect(ok.statusCode).toBe(201);
    expect((await upload(c, "passport_scan", pdf("/Pass 1 "), "my passport.pdf")).statusCode).toBe(201);
    expect((await upload(c, "passport_scan", pdf("/Pass 2 "), "new.pdf")).statusCode).toBe(201);
    const docs = j(await anonGet(`/api/v1/public/application-drafts/${c}`)).documents;
    expect(docs.map((d: any) => [d.kind, d.name])).toEqual([["passport_scan", "new.pdf"]]);
    expect((await upload(c, "photo", await png(), "me.png")).statusCode).toBe(201);
    const del = await app.inject({ method: "DELETE", url: `/api/v1/public/application-drafts/${c}/documents/${docs[0].id}`, headers: BROWSER });
    expect(del.statusCode).toBe(200);
    expect(j(del).documents.map((d: any) => d.kind)).toEqual(["photo"]);
    expect(j(del).missing.documents).toContain("passport_scan");
  });

  it("a complete application is accepted once and lands in the staff inbox with its data and files", async () => {
    const c = await start("albania_abroad", "ar");
    const data = complete({ message: "Available from March." });
    await fill(c, data);
    for (const [kind, body] of [["passport_scan", pdf("/Pass 9 ")], ["cv", pdf("/Cv 9 ")], ["photo", await jpg()], ["diploma", await png(33)]] as const) expect((await upload(c, kind, body, `${kind}.x`)).statusCode).toBe(201);
    expect(j(await anonGet(`/api/v1/public/application-drafts/${c}`)).missing).toEqual({ fields: [], documents: [], invalid: [] });

    const r = await anonPost(`/api/v1/public/application-drafts/${c}/submit`, { consent: true });
    expect(r.statusCode, r.body).toBe(201);
    const ref = j(r).reference as string;
    expect(ref).toMatch(/^APP-[0-9A-F]{8}$/);
    // again: the same answer, nothing new stored
    const again = await anonPost(`/api/v1/public/application-drafts/${c}/submit`, { consent: true });
    expect([again.statusCode, j(again).reference, j(again).alreadySubmitted]).toEqual([200, ref, true]);
    expect(Number((await admin.query("SELECT count(*) FROM inquiries WHERE email = $1", [data.email])).rows[0].count)).toBe(1);

    const inq = (await admin.query("SELECT * FROM inquiries WHERE email = $1", [data.email])).rows[0];
    expect(inq).toMatchObject({ interest: "albania_abroad", route: "abroad", source: "website", locale: "ar", residence_country: "TN", nationality: "TN", email_verified: false, status: "new" });
    expect(inq.full_name).toBe(`Samir ${data.familyName}`);
    expect(inq.consent_version).toBeTruthy();
    expect(inq.message).toContain(ref);
    expect(inq.message.length).toBeLessThanOrEqual(1000);
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE action='application.submitted' AND subject_id=$1", [inq.id])).rows[0].n).toBe(1);

    // closed for good: no more answers or files
    expect((await fill(c, { givenNames: "Changed" })).statusCode).toBe(404);
    expect((await upload(c, "cv", pdf("/Late 1 "))).statusCode).toBe(404);
    expect(j(await anonGet(`/api/v1/public/application-drafts/${c}`)).status).toBe("submitted");

    // staff: the owner sees the application, its answers and files; a person without inbox permission does not
    const staff = await get("owner", `/api/v1/inquiries/${inq.id}/application`);
    expect(staff.statusCode).toBe(200);
    expect(j(staff)).toMatchObject({ reference: ref, route: "albania_abroad", data: { givenNames: "Samir", fatherGivenNames: "Ahmed", profession: "Welder" } });
    expect(j(staff).documents.map((d: any) => d.kind)).toEqual(["cv", "diploma", "passport_scan", "photo"]);
    expect((await get("carol", `/api/v1/inquiries/${inq.id}/application`)).statusCode).toBe(404);

    // the inbox list tells the CRM which enquiries carry an application (and a plain website enquiry does not)
    const list = j(await get("owner", "/api/v1/inquiries?limit=100"));
    expect(list.items.find((x: any) => x.id === inq.id)?.hasApplication).toBe(true);
    expect(list.items.filter((x: any) => x.hasApplication === false).length + list.items.filter((x: any) => x.hasApplication === true).length).toBe(list.items.length);
    const pass = j(staff).documents.find((d: any) => d.kind === "passport_scan");
    const dl = await get("owner", `/api/v1/inquiries/${inq.id}/application/documents/${pass.id}`);
    expect(dl.statusCode).toBe(200);
    expect(Buffer.compare(dl.rawPayload, pdf("/Pass 9 "))).toBe(0);
    expect(String(dl.headers["content-disposition"])).toMatch(/^attachment;/);
    expect(dl.headers["x-content-type-options"]).toBe("nosniff");
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE action='inquiry.application_document_downloaded' AND subject_id=$1", [inq.id])).rows[0].n).toBe(1);
    expect((await get("carol", `/api/v1/inquiries/${inq.id}/application/documents/${pass.id}`)).statusCode).toBe(404);
    expect((await get("owner", `/api/v1/inquiries/${inq.id}/application/documents/${randomUUID()}`)).statusCode).toBe(404);
  });

  it("each route asks for what it needs: Canada needs only a CV and a CV language; a tourist visa needs a passport and a destination", async () => {
    const ca = await start("canada_job_search");
    await fill(ca, { ...complete(), cvLanguage: "en" });
    expect((await anonPost(`/api/v1/public/application-drafts/${ca}/submit`, { consent: true })).statusCode).toBe(422);
    expect((await upload(ca, "cv", pdf("/Ca 1 "))).statusCode).toBe(201);
    expect((await anonPost(`/api/v1/public/application-drafts/${ca}/submit`, { consent: true })).statusCode).toBe(201);

    const tv = await start("tourist_visa");
    const t = { ...complete(), destinationCountry: "FR" } as Record<string, unknown>;
    delete t["profession"]; delete t["fatherGivenNames"]; delete t["motherGivenNames"]; delete t["yearsExperience"];
    await fill(tv, t);
    expect((await upload(tv, "passport_scan", pdf("/Tv 1 "))).statusCode).toBe(201);
    expect((await anonPost(`/api/v1/public/application-drafts/${tv}/submit`, { consent: true })).statusCode).toBe(201);

    const noDest = await start("tourist_visa");
    const d = { ...t }; delete d["destinationCountry"];
    await fill(noDest, d);
    await upload(noDest, "passport_scan", pdf("/Tv 2 "));
    expect(j(await anonPost(`/api/v1/public/application-drafts/${noDest}/submit`, { consent: true })).error.missing.fields).toEqual(["destinationCountry"]);
  });

  it("an application from inside Albania goes through the Inside Albania routing like any enquiry", async () => {
    const c = await start("albania_inside");
    const data = complete({ residenceCountry: "AL" });
    await fill(c, data);
    for (const [kind, body] of [["passport_scan", pdf("/In 1 ")], ["cv", pdf("/In 2 ")], ["photo", await jpg()]] as const) await upload(c, kind, body);
    expect((await anonPost(`/api/v1/public/application-drafts/${c}/submit`, { consent: true })).statusCode).toBe(201);
    const inq = (await admin.query("SELECT route, assignment_state, route_conflict FROM inquiries WHERE email = $1", [data.email])).rows[0];
    expect(inq).toMatchObject({ route: "inside_albania", route_conflict: false });
    expect(["needs_assignment", "assigned", "failed"]).toContain(inq.assignment_state); // decided by the routing, not by the form
    // living elsewhere while asking for "inside Albania" is flagged for the office, not refused
    const x = await start("albania_inside");
    const data2 = complete({ residenceCountry: "TN" });
    await fill(x, data2);
    for (const [kind, body] of [["passport_scan", pdf("/In 3 ")], ["cv", pdf("/In 4 ")], ["photo", await jpg()]] as const) await upload(x, kind, body);
    expect((await anonPost(`/api/v1/public/application-drafts/${x}/submit`, { consent: true })).statusCode).toBe(201);
    expect((await admin.query("SELECT route_conflict FROM inquiries WHERE email = $1", [data2.email])).rows[0].route_conflict).toBe(true);
  });

  it("a bot filling the hidden field gets a polite answer and nothing is stored", async () => {
    const c = await start();
    const before = Number((await admin.query("SELECT count(*) FROM inquiries")).rows[0].count);
    expect((await anonPost(`/api/v1/public/application-drafts/${c}/submit`, { consent: true, website: "http://spam.test" })).statusCode).toBe(202);
    expect(Number((await admin.query("SELECT count(*) FROM inquiries")).rows[0].count)).toBe(before);
  });

  it("an expired draft is dead; unfinished drafts and their files are deleted a week after they expire, submitted ones are kept", async () => {
    const c = await start();
    await fill(c, { givenNames: "Old" });
    await upload(c, "cv", pdf("/Old 1 "));
    const draft = (await admin.query("SELECT id FROM application_drafts WHERE token_hash = encode(sha256($1::bytea),'hex')", [c])).rows[0].id;
    await admin.query("UPDATE application_drafts SET expires_at = now() - interval '1 day' WHERE id=$1", [draft]);
    expect((await anonGet(`/api/v1/public/application-drafts/${c}`)).statusCode).toBe(404);
    expect((await fill(c, { givenNames: "New" })).statusCode).toBe(404);
    expect((await anonPost(`/api/v1/public/application-drafts/${c}/submit`, { consent: true })).statusCode).toBe(404);
    // still stored (inside the grace week), then purged the next time anyone starts an application
    expect(Number((await admin.query("SELECT count(*) FROM application_drafts WHERE id=$1", [draft])).rows[0].count)).toBe(1);
    await admin.query("UPDATE application_drafts SET expires_at = now() - interval '8 days' WHERE id=$1", [draft]);
    const keep = (await admin.query("SELECT id FROM application_drafts WHERE status = 'submitted' LIMIT 1")).rows[0]?.id;
    await start();
    expect(Number((await admin.query("SELECT count(*) FROM application_drafts WHERE id=$1", [draft])).rows[0].count)).toBe(0);
    expect(Number((await admin.query("SELECT count(*) FROM application_documents WHERE draft_id=$1", [draft])).rows[0].count)).toBe(0);
    if (keep) expect(Number((await admin.query("SELECT count(*) FROM application_drafts WHERE id=$1", [keep])).rows[0].count)).toBe(1);
  });

  it("the application tables are closed to the application role: only the functions can touch them", async () => {
    const asApp = new Client({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login") });
    await asApp.connect();
    try {
      await expect(asApp.query("SELECT * FROM application_drafts")).rejects.toThrow();
      await expect(asApp.query("SELECT * FROM application_documents")).rejects.toThrow();
      await expect(asApp.query("DELETE FROM application_drafts")).rejects.toThrow();
      await expect(asApp.query("SELECT gb.application_draft_json($1)", [randomUUID()])).rejects.toThrow(); // internal helper is not callable
    } finally { await asApp.end(); }
  });
  // ── approving an application: the candidate is made from it ─────────────────────────────────────────────────────────────────────
  const post = (who: Who, url: string, payload: object = {}) => app.inject({ method: "POST", url, headers: { authorization: `Bearer ${tokens[who]}`, ...BROWSER }, payload });
  const submitted = async (route: string, files: [string, Buffer][], over: Record<string, unknown> = {}) => {
    const c = await start(route);
    const data = complete(over);
    await fill(c, data);
    for (const [kind, body] of files) expect((await upload(c, kind, body, `${kind}.x`)).statusCode).toBe(201);
    const r = await anonPost(`/api/v1/public/application-drafts/${c}/submit`, { consent: true });
    expect(r.statusCode, r.body).toBe(201);
    const inquiry = (await admin.query("SELECT id FROM inquiries WHERE email = $1", [data.email])).rows[0].id as string;
    return { inquiry, data };
  };

  it("approving a website application makes the candidate from it: details, the applicant's files and photo; the I-Form is ready", async () => {
    const { inquiry, data } = await submitted("albania_abroad", [["passport_scan", pdf("/P 1 ")], ["cv", pdf("/C 1 ")], ["photo", await jpg()], ["diploma", await png(44)]]);
    const r = await post("owner", `/api/v1/inquiries/${inquiry}/convert`);
    expect(r.statusCode, r.body).toBe(200);
    const out = j(r);
    expect([out.fromApplication, out.photo]).toEqual([true, "imported"]);

    const cand = (await admin.query("SELECT *, date_of_birth::text AS dob FROM candidates WHERE id = $1", [out.candidateId])).rows[0];
    expect(cand).toMatchObject({
      given_names: "Samir", family_name: data.familyName, sex: "male", dob: "1990-04-12", nationality: "TN", destination_country: "AL",
      profession: "Welder", father_given_names: "Ahmed", mother_given_names: "Fatma",
    });
    expect((await admin.query("SELECT kind FROM candidate_contacts WHERE candidate_id = $1 ORDER BY kind", [out.candidateId])).rows.map((x) => x.kind)).toEqual(["email", "phone"]);

    // the files are the first version of each document (the photo is the candidate's photo instead), bytes and scan result carried over
    const docs = (await admin.query("SELECT kind, version_no, sha256, scan_result, scan_engine, uploaded_by FROM candidate_documents WHERE candidate_id = $1 ORDER BY kind", [out.candidateId])).rows;
    expect(docs.map((d) => [d.kind, d.version_no])).toEqual([["cv", 1], ["diploma", 1], ["passport_scan", 1]]);
    const app0 = (await admin.query("SELECT kind, sha256, scan_engine FROM application_documents a JOIN inquiries i ON i.application_id = a.draft_id WHERE i.id = $1 AND a.kind <> 'photo' ORDER BY kind", [inquiry])).rows;
    expect(docs.map((d) => d.sha256)).toEqual(app0.map((d) => d.sha256));
    expect(docs.every((d) => d.scan_result === "clean" && d.scan_engine && d.uploaded_by === ids.owner)).toBe(true);
    expect((await admin.query("SELECT count(*)::int AS n FROM candidate_document_reviews r JOIN candidate_documents d ON d.id = r.document_id WHERE d.candidate_id = $1", [out.candidateId])).rows[0].n).toBe(0); // unreviewed
    const photo = (await admin.query("SELECT thumb IS NOT NULL AS thumb, uploaded_by FROM candidate_photos WHERE candidate_id = $1", [out.candidateId])).rows;
    expect(photo).toEqual([{ thumb: true, uploaded_by: ids.owner }]);

    // it is what the office asked for: an Albanian candidate with everything the I-Form needs
    const st = j(await get("owner", `/api/v1/candidates/${out.candidateId}/i-form/status`));
    expect(st).toMatchObject({ applicable: true, destinationCountry: "AL", missing: [] });

    const audit = (await admin.query("SELECT detail FROM audit_events WHERE action = 'inquiry.converted' AND subject_id = $1", [inquiry])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].detail).toMatchObject({ candidateId: out.candidateId, fromApplication: true, documentsCopied: 3 });
    expect((await admin.query("SELECT detail FROM audit_events WHERE action = 'candidate.photo_added' AND subject_id = $1", [out.candidateId])).rows[0].detail).toMatchObject({ source: "website application" });

    // approving again (double click, second person) changes nothing and imports nothing twice
    const again = await post("owner", `/api/v1/inquiries/${inquiry}/convert`);
    expect([again.statusCode, j(again).candidateId, j(again).fromApplication, j(again).photo]).toEqual([200, out.candidateId, false, null]);
    expect(Number((await admin.query("SELECT count(*) FROM candidate_documents WHERE candidate_id = $1", [out.candidateId])).rows[0].count)).toBe(3);
    expect(Number((await admin.query("SELECT count(*) FROM candidate_photos WHERE candidate_id = $1", [out.candidateId])).rows[0].count)).toBe(1);
  });

  it("each path sets its own destination; the destination follows the path, not where the person lives", async () => {
    const dest = async (route: string, over: Record<string, unknown>, files: [string, Buffer][]) => {
      const { inquiry } = await submitted(route, files, over);
      const out = j(await post("owner", `/api/v1/inquiries/${inquiry}/convert`));
      return (await admin.query("SELECT destination_country, profession FROM candidates WHERE id = $1", [out.candidateId])).rows[0];
    };
    expect(await dest("romania", { profession: "Driver" }, [["passport_scan", pdf("/R 1 ")], ["cv", pdf("/R 2 ")]])).toEqual({ destination_country: "RO", profession: "Driver" });
    expect(await dest("canada_job_search", { profession: "Nurse", cvLanguage: "en" }, [["cv", pdf("/K 1 ")]])).toEqual({ destination_country: "CA", profession: "Nurse" });
    expect(await dest("tourist_visa", { destinationCountry: "IT", profession: undefined }, [["passport_scan", pdf("/T 1 ")]])).toMatchObject({ destination_country: "IT" });
    expect(await dest("albania_inside", { residenceCountry: "AL" }, [["passport_scan", pdf("/A 1 ")], ["cv", pdf("/A 2 ")], ["photo", await jpg()]])).toMatchObject({ destination_country: "AL" });
  });

  it("a photo that would not be accepted from staff is left on the application; the approval and the other files still stand", async () => {
    const tiny = await sharp({ create: { width: 50, height: 50, channels: 3, background: { r: 9, g: 9, b: 9 } } }).png().toBuffer();
    const { inquiry } = await submitted("albania_abroad", [["passport_scan", pdf("/S 1 ")], ["cv", pdf("/S 2 ")], ["photo", tiny]]);
    const out = j(await post("owner", `/api/v1/inquiries/${inquiry}/convert`));
    expect([out.fromApplication, out.photo]).toEqual([true, "too_small"]);
    expect(Number((await admin.query("SELECT count(*) FROM candidate_photos WHERE candidate_id = $1", [out.candidateId])).rows[0].count)).toBe(0);
    expect(Number((await admin.query("SELECT count(*) FROM candidate_documents WHERE candidate_id = $1", [out.candidateId])).rows[0].count)).toBe(2);
    expect(j(await get("owner", `/api/v1/candidates/${out.candidateId}/i-form/status`)).missing).toEqual(["photo"]);   // the office is told what is still missing
    // the file is still on the application, for the office to look at
    const staff = j(await get("owner", `/api/v1/inquiries/${inquiry}/application`));
    expect(staff.documents.map((d: any) => d.kind)).toContain("photo");
  });

  it("linking an existing candidate copies nothing onto that candidate", async () => {
    const { inquiry } = await submitted("albania_abroad", [["passport_scan", pdf("/L 1 ")], ["cv", pdf("/L 2 ")], ["photo", await jpg()]]);
    const cid = randomUUID();
    await admin.query("INSERT INTO candidates (id, legal_entity_id, file_no, given_names, family_name, creator_user_id, owner_user_id) VALUES ($1,$2,gb.next_file_no($2),'Existing','Person',$3,$3)", [cid, E1, ids.owner]);
    const out = j(await post("owner", `/api/v1/inquiries/${inquiry}/convert`, { candidateId: cid }));
    expect([out.candidateId, out.fromApplication, out.photo]).toEqual([cid, false, null]);
    expect((await admin.query("SELECT profession, date_of_birth, destination_country FROM candidates WHERE id = $1", [cid])).rows[0]).toEqual({ profession: null, date_of_birth: null, destination_country: null });
    expect(Number((await admin.query("SELECT count(*) FROM candidate_documents WHERE candidate_id = $1", [cid])).rows[0].count)).toBe(0);
    expect(Number((await admin.query("SELECT count(*) FROM candidate_photos WHERE candidate_id = $1", [cid])).rows[0].count)).toBe(0);
  });

  it("only the person who approved can have the photo imported, and only the office can approve", async () => {
    const { inquiry } = await submitted("albania_abroad", [["passport_scan", pdf("/Z 1 ")], ["cv", pdf("/Z 2 ")], ["photo", await jpg()]]);
    expect((await post("carol", `/api/v1/inquiries/${inquiry}/convert`)).statusCode).toBeGreaterThanOrEqual(403); // no inbox permission
    expect(Number((await admin.query("SELECT count(*) FROM candidate_documents d JOIN inquiries i ON i.candidate_id = d.candidate_id WHERE i.id = $1", [inquiry])).rows[0].count)).toBe(0);
    const asApp = new Client({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login") });
    await asApp.connect();
    try {   // an unrelated session that calls the import helper gets nothing
      await asApp.query("BEGIN");
      await asApp.query("SELECT set_config('app.actor_id', $1, true)", [ids.carol]);
      expect((await asApp.query("SELECT * FROM gb.application_photo_for_import($1)", [inquiry])).rowCount).toBe(0);
      await asApp.query("ROLLBACK");
    } finally { await asApp.end(); }
  });
});
