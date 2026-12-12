import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import sharp from "sharp";
import { migrate } from "@globe-bridge/database";
import { mrzCheckDigit } from "@globe-bridge/workflows";
import { buildApp } from "./server";
import { hashPassword } from "./security";
import { contactsIn, titleName } from "./assistant";

// The candidate assistant reads a dropped file into a DRAFT (nothing is created or stored). These tests run the REAL local OCR engine on
// synthetic pictures, like the intake tests do; they are skipped (and say so) where Tesseract is not installed.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const has = (cmd: string, args: string[]) => { try { execFileSync(cmd, args, { stdio: "ignore" }); return true; } catch { return false; } };
const HAS_TESSERACT = has("tesseract", ["--version"]);

const DB = "gb_test_assistant";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";
const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

function zoneLines(o: { exp?: string } = {}): [string, string] {
  const c = (s: string) => String(mrzCheckDigit(s));
  const l1 = "P<ALBTESTI<<ELIRA".padEnd(44, "<");
  const num = "BA1234567", dob = "010203", exp = o.exp ?? "310915", personal = "".padEnd(14, "<");
  const body = num + c(num) + "ALB" + dob + c(dob) + "F" + exp + c(exp) + personal + c(personal);
  return [l1, body + c(body.slice(0, 10) + body.slice(13, 20) + body.slice(21, 43))];
}
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const passportPage = (lines: [string, string]) => sharp(Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="1500" height="900"><rect width="100%" height="100%" fill="white"/>
   <text x="60" y="120" font-family="DejaVu Sans" font-size="48" fill="black">Passport - TESTI Elira</text>
   <text x="60" y="700" font-family="DejaVu Sans Mono" font-size="40" letter-spacing="2" fill="black">${esc(lines[0])}</text>
   <text x="60" y="770" font-family="DejaVu Sans Mono" font-size="40" letter-spacing="2" fill="black">${esc(lines[1])}</text></svg>`)).png().toBuffer();
const textPage = (rows: string[]) => sharp(Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="${200 + rows.length * 90}"><rect width="100%" height="100%" fill="white"/>
   ${rows.map((r, i) => `<text x="60" y="${100 + i * 90}" font-family="DejaVu Sans" font-size="44" fill="black">${esc(r)}</text>`).join("")}</svg>`)).png().toBuffer();
/** A picture with no writing in it: a soft gradient where a face would be. */
const plainPicture = () => sharp(Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800"><defs><radialGradient id="g"><stop offset="0" stop-color="#e0ac8c"/><stop offset="1" stop-color="#cfe0f2"/></radialGradient></defs><rect width="100%" height="100%" fill="url(#g)"/></svg>`)).jpeg().toBuffer();

describe("what the assistant picks out of text (no OCR needed)", () => {
  it("finds e-mail addresses and phone numbers written in international format, in any digits, and nothing else", () => {
    const got = contactsIn(["Contact: Samir.BenAli@Example.COM", "Tel +355 68 445 1527 / 00216 20 123 456", "٠٠٣٥٥ ٦٨ ٤٤٥ ١٥٢٧", "Born 12/05/1990, passport BA1234567, ID 0680441527"]);
    expect(got.emails).toEqual(["samir.benali@example.com"]);
    expect(got.phones).toEqual(["+355684451527", "+21620123456"]); // the Arabic-digit copy of the first number adds nothing; a local-format number is not guessed at
  });
  it("writes capital-letter passport names in a readable way", () => {
    expect(titleName("SAMIR BEN-ALI")).toBe("Samir Ben-Ali");
    expect(titleName("D'ANGELO MARIE")).toBe("D'Angelo Marie");
  });
});

describe.skipIf(!adminUrl || !HAS_TESSERACT)("API: the candidate assistant reads dropped files into a draft", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  const ids = { alice: randomUUID(), viewer: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { alice: "", viewer: "" };
  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const read = (who: Who, bytes: Buffer, name = "file.png") =>
    app.inject({ method: "POST", url: "/api/v1/assistant/read", headers: h(who, { "content-type": "application/octet-stream", "x-file-name": name }), payload: bytes });
  const hint = (r: { body: string }, field: string) => (j(r).hints as Array<Record<string, string>>).find((x) => x.field === field);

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
      await admin.query("INSERT INTO users (id, email, display_name) VALUES ($1,$2,$3)", [id, `${k}@assistant.test`, k]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string, kind: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,$3)", [u, p, kind]);
    for (const p of ["candidate:view", "candidate:create", "candidate:update"]) await grant(ids.alice, p, "created");
    await grant(ids.viewer, "candidate:view", "all");
    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@assistant.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  it("a passport picture becomes a draft: every field a printed check digit confirms is 'checked', names are only 'unverified'", async () => {
    const r = await read("alice", await passportPage(zoneLines()), "passport.png");
    expect(r.statusCode, r.body).toBe(200);
    expect(j(r)).toMatchObject({ kind: "passport", verified: true, file: { name: "passport.png", contentType: "image/png" } });
    expect(j(r).engine).toMatch(/^tesseract/);
    expect(hint(r, "dateOfBirth")).toMatchObject({ value: "2001-02-03", trust: "checked" });
    expect(hint(r, "passportExpiry")).toMatchObject({ value: "2031-09-15", trust: "checked" });
    expect(hint(r, "passportNumber")).toMatchObject({ value: "BA1234567", trust: "checked" });
    expect(hint(r, "nationality")).toMatchObject({ value: "AL", trust: "checked" });
    expect(hint(r, "sex")).toMatchObject({ value: "female", trust: "checked" });
    expect(hint(r, "familyName")).toMatchObject({ value: "Testi", trust: "unverified" });
    expect(hint(r, "givenNames")).toMatchObject({ value: "Elira", trust: "unverified" });
  }, 90_000);

  it("a misread date (its check digit disagrees) is left out and named as a problem, never offered", async () => {
    const [l1, l2] = zoneLines();
    const r = await read("alice", await passportPage([l1, l2.slice(0, 21) + "310916" + l2.slice(27)]));
    expect(r.statusCode, r.body).toBe(200);
    expect(j(r).verified).toBe(false);
    expect(hint(r, "passportExpiry")).toBeUndefined();
    expect(j(r).problems).toEqual(expect.arrayContaining(["mrz.expiry_unconfirmed", "mrz.checks_failed"]));
  }, 90_000);

  it("a birth certificate gives the printed birth date and the parents' lines, all unverified", async () => {
    const r = await read("alice", await textPage(["Birth Certificate", "Name: Elira Testi", "Date of birth: 12/05/1990", "Father: Besnik Testi", "Mother: Drita Hoxha"]), "cert.png");
    expect(r.statusCode, r.body).toBe(200);
    expect(j(r)).toMatchObject({ kind: "birth_certificate", verified: false });
    expect(hint(r, "dateOfBirth")).toMatchObject({ value: "1990-05-12", trust: "unverified" });
    expect(j(r).parents).toEqual([{ who: "father", value: "Besnik Testi" }, { who: "mother", value: "Drita Hoxha" }]);
  }, 90_000);

  it("a CV gives the profession written on it, and the e-mail and phone number printed on it", async () => {
    const r = await read("alice", await textPage(["Curriculum Vitae", "Profession: Welder", "Email: samir@example.com", "Phone: +355 68 445 1527"]), "cv.png");
    expect(r.statusCode, r.body).toBe(200);
    expect(j(r)).toMatchObject({ kind: "cv", emails: ["samir@example.com"], phones: ["+355684451527"] });
    expect(hint(r, "profession")).toMatchObject({ value: "Welder", trust: "unverified" });
  }, 90_000);

  it("a picture with no writing is taken for the person's photo, and nothing is invented from it", async () => {
    const r = await read("alice", await plainPicture(), "me.jpg");
    expect(r.statusCode, r.body).toBe(200);
    expect(j(r)).toMatchObject({ kind: "photo", hints: [], parents: [], emails: [], phones: [] });
  }, 90_000);

  it("keeps an Arabic file name that arrives percent-encoded, and cleans a path out of any name", async () => {
    const png = await textPage(["Curriculum Vitae", "Work Experience", "Profession: Tailor"]);
    const a = await read("alice", png, encodeURIComponent("السيرة الذاتية.png"));
    expect(j(a).file.name).toBe("السيرة الذاتية.png");
    const b = await read("alice", png, encodeURIComponent("..\\..\\evil/cv.png"));
    expect(j(b).file.name).toBe("cv.png");
  }, 90_000);

  it("reading creates nothing and the audit line holds no value", async () => {
    const before = (await admin.query("SELECT count(*)::int AS n FROM candidates")).rows[0].n;
    const r = await read("alice", await passportPage(zoneLines()));
    expect(r.statusCode).toBe(200);
    expect((await admin.query("SELECT count(*)::int AS n FROM candidates")).rows[0].n).toBe(before);
    const line = (await admin.query("SELECT detail FROM audit_events WHERE action='assistant.file_read' ORDER BY id DESC LIMIT 1")).rows[0].detail;
    expect(line.kind).toBe("passport");
    const text = JSON.stringify(line);
    for (const secret of ["BA1234567", "Testi", "TESTI", "2001-02-03", "310915"]) expect(text).not.toContain(secret);
  }, 90_000);

  it("only people who may add candidates can use it; a signed-out caller is refused", async () => {
    const png = await textPage(["Curriculum Vitae"]);
    expect((await read("viewer", png)).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/v1/assistant/status", headers: h("viewer") })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/v1/assistant/read", headers: { "content-type": "application/octet-stream" }, payload: png })).statusCode).toBe(401);
    const ok = await app.inject({ method: "GET", url: "/api/v1/assistant/status", headers: h("alice") });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(j(ok)).toMatchObject({ reader: "local", ocrAvailable: true, external: { connected: false }, videos: "not_supported_yet" });
  });

  it("refuses a file that is not a picture or a safe PDF", async () => {
    expect((await read("alice", Buffer.from("just some text"))).statusCode).toBe(415);
    const scripted = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1");
    const r = await read("alice", scripted, "x.pdf");
    expect(r.statusCode).toBe(422);
    expect(JSON.stringify(j(r))).toMatch(/document\.active_content/);
  });
});
