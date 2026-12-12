import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import JSZip from "jszip";
import { migrate, withActor } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";
import { DOCX } from "./company";

// The owner's company details and the replaceable I-Form template (migration 0047).
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_company";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";
const BANNER = "DRAFT – NOT OFFICIAL FORM";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: company details and the replaceable I-Form template", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", bob: "" };
  const builtIn = readFileSync(new URL("./assets/i-form-template.docx", import.meta.url));

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who?: Who, extra: Record<string, string> = {}) => (who ? { authorization: `Bearer ${tokens[who]}`, ...extra } : extra);
  const get = (who: Who | undefined, url: string) => app.inject({ url, headers: h(who) });
  const put = (who: Who, url: string, body: object) => app.inject({ method: "PUT", url, headers: h(who), payload: body });
  const post = (who: Who | undefined, url: string, body: object = {}) => app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": randomUUID() }), payload: body });
  const upload = (who: Who | undefined, file: Buffer, query = "official=false", name = "i-form.docx") =>
    app.inject({ method: "POST", url: `/api/v1/form-templates/i-form?legalEntityId=${E1}&${query}`, headers: h(who, { "content-type": DOCX, "x-file-name": name }), payload: file });
  const code = (r: { body: string }) => j(r).error?.code;

  /** The built-in template with one extra paragraph, so each version can be told apart in a downloaded form. */
  const withMarker = async (marker: string, extraFiles: Record<string, string> = {}) => {
    const zip = await JSZip.loadAsync(builtIn);
    const xml = await zip.file("word/document.xml")!.async("string");
    zip.file("word/document.xml", xml.replace("<w:body>", `<w:body><w:p><w:r><w:t>${marker}</w:t></w:r></w:p>`));
    for (const [n, c] of Object.entries(extraFiles)) zip.file(n, c);
    return zip.generateAsync({ type: "nodebuffer" });
  };
  const downloaded = async (who: Who, candidateId: string) => {
    const r = await app.inject({ url: `/api/v1/candidates/${candidateId}/i-form`, headers: h(who) });
    expect(r.statusCode).toBe(200);
    return (await (await JSZip.loadAsync(r.rawPayload)).file("word/document.xml")!.async("string"));
  };

  let cand = "";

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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner) VALUES ($1,$2,$3,$4)", [id, `${k}@co.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u, p]);
    await grant(ids.owner, "*:*");
    for (const p of ["candidate:view", "candidate:create", "candidate:update", "candidate:export"]) await grant(ids.alice, p);
    await grant(ids.bob, "candidate:view");

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@co.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
    cand = j(await post("alice", "/api/v1/candidates", { legalEntityId: E1, givenNames: "Mohammed", familyName: "Ben Salah", destinationCountry: "AL",
      dateOfBirth: "1990-01-01", fatherGivenNames: "Ahmed", motherGivenNames: "Fatma" })).id;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  // ───────────── company details
  it("starts empty: nothing about the company is assumed, and a visitor gets nothing until the owner enters it", async () => {
    expect(j(await get("alice", `/api/v1/company-profile?legalEntityId=${E1}`))).toEqual({ entityName: "Test Entity", profile: null });
    expect(j(await get(undefined, "/api/v1/public/company"))).toEqual({ company: null });
    expect((await get(undefined, `/api/v1/company-profile?legalEntityId=${E1}`)).statusCode).toBe(401);
  });

  it("only the owner can save the details, and the database refuses anyone else on its own", async () => {
    const body = { legalEntityId: E1, version: 0, address: "Rruga Test 1" };
    expect((await put("alice", "/api/v1/company-profile", body)).statusCode).toBe(403);
    expect((await put("bob", "/api/v1/company-profile", body)).statusCode).toBe(403);
    await expect(withActor(appPool, ids.alice, (db) => db.query("SELECT gb.company_profile_set($1,$2,0)", [E1, JSON.stringify({ address: "Sneaky 1" })])))
      .rejects.toMatchObject({ code: "42501" });
    expect(j(await get("owner", `/api/v1/company-profile?legalEntityId=${E1}`)).profile).toBeNull();
  });

  it("a field must look like what it is: e-mail, international phone, https website; unknown fields are refused", async () => {
    const bad = async (extra: object) => code(await put("owner", "/api/v1/company-profile", { legalEntityId: E1, version: 0, ...extra }));
    expect(await bad({ email: "not-an-email" })).toBe("validation.failed");
    expect(await bad({ phone: "0680000000" })).toBe("validation.failed");
    expect(await bad({ whatsapp: "+1" })).toBe("validation.failed");
    expect(await bad({ website: "http://insecure.example" })).toBe("validation.failed");
    expect(await bad({ website: "javascript:alert(1)" })).toBe("validation.failed");
    expect(await bad({ isOwner: true })).toBe("validation.failed");
    expect(j(await get("owner", `/api/v1/company-profile?legalEntityId=${E1}`)).profile).toBeNull();
  });

  it("the owner enters the details; staff read all of them, a visitor reads only the contact lines (never the numbers)", async () => {
    const r = await put("owner", "/api/v1/company-profile", { legalEntityId: E1, version: 0, legalName: "Test Company SHPK", registrationNo: "L12345678A", taxNo: "TAX-99887",
      address: "Rruga Test 1", city: "Tirana, Albania", email: "hello@example.com", phone: "+355 68 000 0000", whatsapp: "+355 68 111 2222", website: "https://example.com" });
    expect(r.statusCode).toBe(200);
    expect(j(r)).toMatchObject({ version: 1, profile: { legalName: "Test Company SHPK", registrationNo: "L12345678A", city: "Tirana, Albania", version: 1 } });
    const staff = j(await get("alice", `/api/v1/company-profile?legalEntityId=${E1}`)).profile;
    expect(staff).toMatchObject({ registrationNo: "L12345678A", taxNo: "TAX-99887", address: "Rruga Test 1" });
    const pub = await get(undefined, "/api/v1/public/company");
    expect(pub.statusCode).toBe(200);
    expect(j(pub).company).toEqual({ legalName: "Test Company SHPK", address: "Rruga Test 1", city: "Tirana, Albania", email: "hello@example.com",
      phone: "+355 68 000 0000", whatsapp: "+355 68 111 2222", website: "https://example.com" });
    expect(pub.body).not.toMatch(/L12345678A|TAX-99887|registration|taxNo/i);
  });

  it("two people saving at once cannot overwrite each other; an empty field clears it; the log names fields, never values", async () => {
    const stale = await put("owner", "/api/v1/company-profile", { legalEntityId: E1, version: 0, address: "Elsewhere" });
    expect(stale.statusCode).toBe(409);
    expect(j(stale).error).toMatchObject({ code: "conflict.version", currentVersion: 1 });
    const cleared = j(await put("owner", "/api/v1/company-profile", { legalEntityId: E1, version: 1, legalName: "Test Company SHPK", registrationNo: "L12345678A", address: "Rruga Test 2", website: "" }));
    expect(cleared.version).toBe(2);
    expect(cleared.profile).toMatchObject({ address: "Rruga Test 2", website: null, email: null, taxNo: null });
    const rows = (await admin.query("SELECT detail FROM audit_events WHERE action = 'company.profile_saved'")).rows;
    expect(rows.length).toBe(2);
    for (const r of rows) expect(JSON.stringify(r.detail)).not.toMatch(/L12345678A|TAX-99887|Rruga|example\.com|\+355/);
  });

  // ───────────── I-Form template versions
  it("starts on the built-in draft template; every filled form says DRAFT – NOT OFFICIAL FORM", async () => {
    expect(j(await get("owner", `/api/v1/form-templates/i-form?legalEntityId=${E1}`))).toEqual({ items: [], usingBuiltIn: true });
    const xml = await downloaded("alice", cand);
    expect(xml).toContain(BANNER);
    expect(xml).toContain("Mohammed Ben Salah");
  });

  it("only the owner can see or change templates", async () => {
    const file = await withMarker("MARKER-X");
    expect((await upload("alice", file)).statusCode).toBe(403);
    expect((await upload("bob", file)).statusCode).toBe(403);
    expect((await upload(undefined, file)).statusCode).toBe(401);
    expect((await get("alice", `/api/v1/form-templates/i-form?legalEntityId=${E1}`)).statusCode).toBe(403);
    expect((await post("alice", `/api/v1/form-templates/i-form/use-builtin`, { legalEntityId: E1 })).statusCode).toBe(403);
    await expect(withActor(appPool, ids.alice, (db) => db.query("SELECT gb.form_template_add($1,'i_form','x.docx',$2,$3,false,NULL)", [E1, "0".repeat(64), file])))
      .rejects.toMatchObject({ code: "42501" });
    expect((await admin.query("SELECT count(*)::int AS n FROM form_templates")).rows[0].n).toBe(0);
  });

  it("a file the CRM cannot fill is refused before it is stored: not Word, no rows to fill, macros, too big", async () => {
    expect(code(await upload("owner", Buffer.from("plain text, not a Word file")))).toBe("iform.template_invalid");
    const empty = new JSZip();
    empty.file("[Content_Types].xml", "<Types/>");
    empty.file("word/document.xml", "<w:document><w:body><w:p/></w:body></w:document>");
    const noRows = await upload("owner", await empty.generateAsync({ type: "nodebuffer" }));
    expect(noRows.statusCode).toBe(422);
    expect(j(noRows).error).toMatchObject({ code: "iform.template_invalid" });
    expect(j(noRows).error.message).toMatch(/cannot fill this form/);
    const macro = await upload("owner", await withMarker("MACRO", { "word/vbaProject.bin": "MZ" }));
    expect(code(macro)).toBe("iform.template_invalid");
    expect(j(macro).error.message).toMatch(/macros/);
    expect((await upload("owner", Buffer.concat([builtIn, Buffer.alloc(5 * 1024 * 1024)]))).statusCode).toBe(413);
    expect((await admin.query("SELECT count(*)::int AS n FROM form_templates")).rows[0].n).toBe(0);
  });

  it("a new upload becomes the version in use but stays a draft: the DRAFT line remains until the owner says it is official", async () => {
    const r = await upload("owner", await withMarker("MARKER-V1"), "official=false", "my-form.docx");
    expect(r.statusCode).toBe(201);
    expect(j(r)).toMatchObject({ usingBuiltIn: false, items: [{ version: 1, fileName: "my-form.docx", official: false, officialNote: null, active: true, uploadedBy: "owner" }] });
    const xml = await downloaded("alice", cand);
    expect(xml).toContain("MARKER-V1");
    expect(xml).toContain(BANNER);
    expect(xml).toContain("Mohammed Ben Salah");
  });

  it("marking a version official needs a note of where it came from; only then does the DRAFT line go", async () => {
    const file = await withMarker("MARKER-V2");
    expect(code(await upload("owner", file, "official=true"))).toBe("rule.template_official_note");
    expect(code(await upload("owner", file, "official=true&note=ok"))).toBe("rule.template_official_note");
    expect(j(await get("owner", `/api/v1/form-templates/i-form?legalEntityId=${E1}`)).items).toHaveLength(1);
    const r = await upload("owner", file, `official=true&note=${encodeURIComponent("Blank form supplied by the authority, 12 Dec 2026")}`);
    expect(r.statusCode).toBe(201);
    const items = j(r).items;
    expect(items.map((x: any) => [x.version, x.active, x.official])).toEqual([[2, true, true], [1, false, false]]);
    expect(items[0].officialNote).toBe("Blank form supplied by the authority, 12 Dec 2026");
    const xml = await downloaded("alice", cand);
    expect(xml).toContain("MARKER-V2");
    expect(xml).not.toContain(BANNER);
    expect(xml).toContain("Mohammed Ben Salah");
    // Who used what is on the permanent record.
    const last = (await admin.query("SELECT detail FROM audit_events WHERE action = 'candidate.iform_downloaded' ORDER BY id DESC LIMIT 1")).rows[0].detail;
    expect(last.template).toEqual({ version: 2, official: true });
  });

  it("switching back to an earlier version, or to the built-in template, takes effect at once; nothing is ever deleted", async () => {
    const v1 = j(await get("owner", `/api/v1/form-templates/i-form?legalEntityId=${E1}`)).items.find((x: any) => x.version === 1);
    expect((await post("alice", `/api/v1/form-templates/i-form/${v1.id}/activate`)).statusCode).toBe(403);
    const back = await post("owner", `/api/v1/form-templates/i-form/${v1.id}/activate`);
    expect(back.statusCode).toBe(200);
    expect(j(back).items.map((x: any) => [x.version, x.active])).toEqual([[2, false], [1, true]]);
    let xml = await downloaded("alice", cand);
    expect(xml).toContain("MARKER-V1");
    expect(xml).toContain(BANNER);
    const builtin = await post("owner", "/api/v1/form-templates/i-form/use-builtin", { legalEntityId: E1 });
    expect(j(builtin).usingBuiltIn).toBe(true);
    xml = await downloaded("alice", cand);
    expect(xml).not.toMatch(/MARKER-V/);
    expect(xml).toContain(BANNER);
    expect(j(builtin).items).toHaveLength(2);
    expect((await admin.query("SELECT count(*)::int AS n FROM form_templates WHERE active")).rows[0].n).toBe(0);
  });

  it("a stored version is a record: it cannot be edited or deleted, and only one is ever in use", async () => {
    await expect(admin.query("UPDATE form_templates SET official = true, official_note = 'forged'")).rejects.toThrow();
    await expect(admin.query("UPDATE form_templates SET content = '\\x00'::bytea")).rejects.toThrow();
    await expect(admin.query("DELETE FROM form_templates")).rejects.toThrow();
    await expect(admin.query("TRUNCATE form_templates")).rejects.toThrow();
    await expect(admin.query("UPDATE form_templates SET active = true")).rejects.toThrow(); // two at once: the unique index refuses
    const sha = (await admin.query("SELECT sha256, size_bytes FROM form_templates WHERE version = 1")).rows[0];
    expect(sha.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(sha.size_bytes).toBeGreaterThan(1000);
  });

  it("the template choice is written to the log without its content", async () => {
    const rows = (await admin.query("SELECT action, detail FROM audit_events WHERE action LIKE 'form_template.%'")).rows;
    const actions = rows.map((r) => r.action);
    for (const a of ["form_template.added", "form_template.activated", "form_template.builtin_selected"]) expect(actions).toContain(a);
    for (const r of rows) expect(JSON.stringify(r.detail)).not.toMatch(/MARKER|PK/);
  });
});
