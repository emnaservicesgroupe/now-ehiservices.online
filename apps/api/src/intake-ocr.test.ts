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
import { parentLabels } from "./intake";

// Reading a photo or scan of a passport and the text of a document, on this computer, with Tesseract. These tests run the REAL engine on
// synthetic pictures; they are skipped (and say so) where Tesseract is not installed.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const has = (cmd: string, args: string[]) => { try { execFileSync(cmd, args, { stdio: "ignore" }); return true; } catch { return false; } };
const HAS_TESSERACT = has("tesseract", ["--version"]);
const HAS_PDF_TOOLS = has("pdftoppm", ["-v"]) && has("python3", ["-c", "import PIL"]);

const DB = "gb_test_intake_ocr";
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
/** A page picture with some text at the top and the two zone lines at the bottom, like the data page of a passport. */
const passportPage = (lines: [string, string] | null) => sharp(Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="1500" height="900"><rect width="100%" height="100%" fill="white"/>
   <text x="60" y="120" font-family="DejaVu Sans" font-size="48" fill="black">Passport - TESTI Elira</text>
   ${lines ? `<text x="60" y="700" font-family="DejaVu Sans Mono" font-size="40" letter-spacing="2" fill="black">${esc(lines[0])}</text>
   <text x="60" y="770" font-family="DejaVu Sans Mono" font-size="40" letter-spacing="2" fill="black">${esc(lines[1])}</text>` : ""}</svg>`)).png().toBuffer();
const textPage = (rows: string[]) => sharp(Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="700"><rect width="100%" height="100%" fill="white"/>
   ${rows.map((r, i) => `<text x="60" y="${100 + i * 90}" font-family="DejaVu Sans" font-size="44" fill="black">${esc(r)}</text>`).join("")}</svg>`)).png().toBuffer();

describe("parent labels (no OCR needed)", () => {
  it("finds the father's and mother's line by its printed label, in Arabic, English and Albanian, and says nothing else", () => {
    const got = parentLabels(["شهادة ميلاد", "اسم الأب: محمد علي", "Mother: Elira Hoxha", "Babai: Besnik Hoxha", "Nëna: Drita Hoxha", "Father:", "Date of birth: 2001"]);
    expect(got).toEqual([
      { who: "father", value: "محمد علي", line: 2 }, { who: "mother", value: "Elira Hoxha", line: 3 },
      { who: "father", value: "Besnik Hoxha", line: 4 }, { who: "mother", value: "Drita Hoxha", line: 5 },
    ]);
  });
});

describe.skipIf(!adminUrl || !HAS_TESSERACT)("API: reading photos and scans with local OCR", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  const ids = { alice: randomUUID(), carol: randomUUID(), viewer: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { alice: "", carol: "", viewer: "" };
  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const send = (who: Who, cand: string, route: string, bytes: Buffer) =>
    app.inject({ method: "POST", url: `/api/v1/candidates/${cand}/intake/${route}`, headers: h(who, { "content-type": "application/octet-stream" }), payload: bytes });
  const newCand = async (who: Who = "alice") =>
    j(await app.inject({ method: "POST", url: "/api/v1/candidates", headers: h(who, { "idempotency-key": randomUUID() }), payload: { legalEntityId: E1, givenNames: "Elira", familyName: "Testi" } })).id as string;
  const field = (r: { body: string }, f: string) => (j(r).suggestions as Array<Record<string, any>>).find((s) => s.field === f)!;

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
      await admin.query("INSERT INTO users (id, email, display_name) VALUES ($1,$2,$3)", [id, `${k}@ocr.test`, k]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string, kind: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,$3)", [u, p, kind]);
    for (const u of [ids.alice, ids.carol]) for (const p of ["candidate:view", "candidate:create", "candidate:update", "candidate:view_identity"]) await grant(u, p, "created");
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
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@ocr.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  it("reads the zone from a picture of a passport page, and accepts it only because every check digit agrees", async () => {
    const cand = await newCand();
    const r = await send("alice", cand, "passport-image", await passportPage(zoneLines()));
    expect(r.statusCode, r.body).toBe(200);
    expect(j(r)).toMatchObject({ readable: true, ok: true, source: "passport_image" });
    expect(j(r).engine).toMatch(/^tesseract/);
    expect(field(r, "dateOfBirth")).toMatchObject({ read: "2001-02-03", status: "fills_empty", fillable: true });
    expect(field(r, "passportExpiry")).toMatchObject({ read: "2031-09-15", status: "fills_empty", fillable: true });
    expect(field(r, "familyName")).toMatchObject({ status: "same" });
    expect(field(r, "passportNumber")).toMatchObject({ status: "fills_empty", fillable: false });
    const after = j(await app.inject({ url: `/api/v1/candidates/${cand}`, headers: h("alice") }));
    expect(after.version).toBe(1);                                   // nothing was written
  }, 90_000);

  it("a misread date (its check digit no longer agrees) is flagged, never offered", async () => {
    const cand = await newCand();
    const [l1, l2] = zoneLines();
    const r = await send("alice", cand, "passport-image", await passportPage([l1, l2.slice(0, 21) + "310916" + l2.slice(27)]));
    expect(r.statusCode, r.body).toBe(200);
    expect(j(r).ok).toBe(false);
    expect(field(r, "passportExpiry")).toMatchObject({ status: "needs_check", fillable: false });
  }, 90_000);

  it("a picture with no zone says so instead of inventing one", async () => {
    const cand = await newCand();
    const r = await send("alice", cand, "passport-image", await passportPage(null));
    expect(r.statusCode, r.body).toBe(200);
    expect(j(r)).toMatchObject({ readable: false, suggestions: [] });
    expect(j(r).problems).toEqual(["mrz.not_found"]);
  }, 90_000);

  it.skipIf(!HAS_PDF_TOOLS)("reads the zone from a scanned PDF too", async () => {
    const cand = await newCand();
    const png = await passportPage(zoneLines());
    const pdf = execFileSync("python3", ["-c", "import sys,io;from PIL import Image;im=Image.open(io.BytesIO(sys.stdin.buffer.read())).convert('RGB');b=io.BytesIO();im.save(b,'PDF',resolution=150);sys.stdout.buffer.write(b.getvalue())"], { input: png, maxBuffer: 20_000_000 });
    const r = await send("alice", cand, "passport-image", pdf);
    expect(r.statusCode, r.body).toBe(200);
    expect(j(r)).toMatchObject({ readable: true, ok: true });
  }, 120_000);

  it("refuses what the document checks refuse before any OCR runs, and what is not a document at all", async () => {
    const cand = await newCand();
    const scripted = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1");
    expect(j(await send("alice", cand, "passport-image", scripted)).error.code).toBe("document.active_content");
    expect((await send("alice", cand, "passport-image", Buffer.from("just some text"))).statusCode).toBe(415);
    expect((await send("alice", cand, "document-text", Buffer.alloc(0))).statusCode).toBe(415);
  });

  it("only people who may change the file can use it, and a file hidden from you is not found", async () => {
    const cand = await newCand();
    const page = await passportPage(zoneLines());
    expect((await send("viewer", cand, "passport-image", page)).statusCode).toBe(403);
    // the permission is checked BEFORE the file is looked at or any OCR work starts: even junk bytes get 403 / 404, not 415
    expect((await send("viewer", cand, "passport-image", Buffer.from("junk"))).statusCode).toBe(403);
    expect(j(await send("carol", cand, "document-text", Buffer.from("junk"))).error.code).toBe("not_found");
    expect(j(await send("carol", cand, "passport-image", page)).error.code).toBe("not_found");
    expect((await app.inject({ method: "POST", url: `/api/v1/candidates/${cand}/intake/passport-image`, headers: { "content-type": "application/octet-stream" }, payload: page })).statusCode).toBe(401);
  });

  it("reads the text of a document for a person to read: never verified, never filled in, and the audit holds counts only", async () => {
    const cand = await newCand();
    const r = await send("alice", cand, "document-text", await textPage(["Birth certificate", "Father: Besnik Qemali", "Mother: Drita Qemali"]));
    expect(r.statusCode, r.body).toBe(200);
    expect(j(r).verified).toBe(false);
    const all = (j(r).pages as string[][]).flat().join("\n");
    expect(all).toMatch(/Besnik/);
    expect(j(r).parents).toEqual(expect.arrayContaining([expect.objectContaining({ who: "father", value: expect.stringMatching(/Besnik/) })]));
    const cur = j(await app.inject({ url: `/api/v1/candidates/${cand}`, headers: h("alice") }));
    expect(cur.fatherGivenNames ?? null).toBeNull();                 // nothing was written into the file
    const audit = (await admin.query("SELECT detail::text AS d FROM audit_events WHERE action='candidate.intake_text_read' AND subject_id=$1", [cand])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].d).not.toMatch(/Besnik|Drita|Qemali/);
  }, 90_000);
});
