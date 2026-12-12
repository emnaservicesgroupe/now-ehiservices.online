import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import JSZip from "jszip";
import sharp from "sharp";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";
import { ageOn, todayIn } from "./age";
import { readImageInfo } from "./image-info";
import { buildIForm, xmlEscape } from "./i-form";
import { missingForIForm } from "./candidate-forms";

// ---- synthetic images: valid headers (size is read from them), no binary fixtures in the repository
const png = (w: number, h: number) => {
  const b = Buffer.alloc(33 + 12);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write("IHDR", 12, "ascii"); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); b[24] = 8; b[25] = 2;
  b.write("IEND", 37, "ascii");
  return b;
};
const jpeg = (w: number, h: number, salt = 0) => {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([salt & 255, 0xff, 0xd9])]);
};

/** A real, decodable JPEG (the upload now makes a thumbnail, so a header alone is not enough). `salt` changes the colour. */
const real = (w: number, h: number, salt = 0) => sharp({ create: { width: w, height: h, channels: 3, background: { r: salt & 255, g: 90, b: 160 } } }).jpeg().toBuffer();

describe("image detection (from bytes only)", () => {
  it("reads size and type of JPEG and PNG", () => {
    expect(readImageInfo(jpeg(480, 640))).toEqual({ contentType: "image/jpeg", width: 480, height: 640 });
    expect(readImageInfo(png(300, 400))).toEqual({ contentType: "image/png", width: 300, height: 400 });
  });
  it("rejects everything else, truncated files and zero sizes", () => {
    for (const bad of [Buffer.alloc(0), Buffer.from("GIF89a....."), Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), Buffer.from("%PDF-1.7"), jpeg(10, 10).subarray(0, 12), png(10, 10).subarray(0, 20), Buffer.from([0xff, 0xd8, 0xff])]) {
      expect(readImageInfo(bad)).toBeNull();
    }
    expect(readImageInfo(jpeg(0, 50))).toBeNull();
  });
});

describe("age", () => {
  const t = (y: number, m: number, d: number) => ({ y, m, d });
  it("counts completed years, exactly on the birthday", () => {
    expect(ageOn("1990-06-15", t(2026, 6, 14))).toBe(35);
    expect(ageOn("1990-06-15", t(2026, 6, 15))).toBe(36);
    expect(ageOn("1990-06-15", t(2026, 6, 16))).toBe(36);
    expect(ageOn("2000-12-31", t(2026, 1, 1))).toBe(25);
  });
  it("29 February: completed on 1 March in a common year, on the day in a leap year", () => {
    expect(ageOn("2000-02-29", t(2026, 2, 28))).toBe(25);
    expect(ageOn("2000-02-29", t(2026, 3, 1))).toBe(26);
    expect(ageOn("2000-02-29", t(2028, 2, 29))).toBe(28);
  });
  it("refuses impossible dates, other formats and birth dates after today", () => {
    for (const bad of ["2023-02-30", "2023-13-01", "23-01-01", "2023/01/01", "", "2030-01-01"]) expect(ageOn(bad, t(2026, 6, 1))).toBeNull();
    expect(ageOn("2026-06-02", t(2026, 6, 1))).toBeNull();
    expect(ageOn("2026-06-01", t(2026, 6, 1))).toBe(0);
  });
  it("'today' is the calendar date in the business time zone, not the server's", () => {
    // 23:30 UTC on 31 Dec is already 1 Jan in Tirane (UTC+1).
    expect(todayIn("Europe/Tirane", new Date("2026-12-31T23:30:00Z"))).toEqual({ y: 2027, m: 1, d: 1 });
    expect(todayIn("America/Toronto", new Date("2027-01-01T03:30:00Z"))).toEqual({ y: 2026, m: 12, d: 31 });
  });
});

describe("I-Form document", () => {
  const template = readFileSync(new URL("./assets/i-form-template.docx", import.meta.url));
  const base = { givenNames: "Mohammed Amine", familyName: "Ben Salah", fatherName: "Ahmed", motherName: "Fatma", age: 34, photo: null };
  const open = async (b: Buffer) => { const z = await JSZip.loadAsync(b); return { z, xml: await z.file("word/document.xml")!.async("string") }; };

  it("fills only name, father, mother, age and photo — every other box stays empty", async () => {
    const { xml, z } = await open(await buildIForm(template, { ...base, photo: { ...readImageInfo(jpeg(360, 470))!, bytes: jpeg(360, 470) } }));
    expect(xml).toContain("Mohammed Amine Ben Salah");
    expect(xml).toContain(">Ahmed<");
    expect(xml).toContain(">Fatma<");
    expect(xml).toContain(">34<");
    expect(xml).toContain('r:embed="rIdGbPhoto"');
    expect(z.file("word/media/gb-photo.jpg")).toBeTruthy();
    expect(await z.file("word/_rels/document.xml.rels")!.async("string")).toContain('Id="rIdGbPhoto"');
    expect(await z.file("[Content_Types].xml")!.async("string")).toMatch(/Extension="jpg"[^>]*image\/jpeg/);
    // the template's own wording is untouched
    for (const label of ["Name/Surname", "Fathers name", "Mothers Name", "Mobile number", "E-mail address"]) expect(xml).toContain(label);
    // with nothing to say about father/mother/age/photo, those boxes stay empty
    const blank = await open(await buildIForm(template, { ...base, fatherName: null, motherName: null, age: null }));
    expect(blank.xml).not.toContain("Ahmed");
    expect(blank.xml).not.toContain("Age:");
    expect(blank.xml).not.toContain("<w:drawing>");
  });

  it("keeps names literal: markup, ampersands and $-patterns cannot alter the document", async () => {
    const { xml } = await open(await buildIForm(template, { ...base, givenNames: "<w:p>Bad</w:p> & $& $1 $'", familyName: 'O"Brien\u0000\u0007' }));
    expect(xml).toContain("&lt;w:p&gt;Bad&lt;/w:p&gt; &amp; $&amp; $1 $&apos;");
    expect(xml).toContain("O&quot;Brien");
    expect(xml).not.toContain("<w:p>Bad");
    expect(xml).not.toMatch(/[\u0000-\u0008]/);
    expect(xmlEscape("a\u000Bb")).toBe("ab");
  });

  it("fits any photo inside the box without distorting it", async () => {
    for (const [w, h] of [[360, 470], [800, 400], [400, 800], [100, 100]] as const) {
      const { xml } = await open(await buildIForm(template, { ...base, photo: { ...readImageInfo(jpeg(w, h))!, bytes: jpeg(w, h) } }));
      const [cx, cy] = /<wp:extent cx="(\d+)" cy="(\d+)"/.exec(xml)!.slice(1).map(Number) as [number, number];
      expect(cx / cy).toBeCloseTo(w / h, 2);
      expect(cx).toBeLessThanOrEqual(36 * 36000 + 1);
      expect(cy).toBeLessThanOrEqual(47 * 36000 + 1);
    }
  });

  it("uses the PNG part and content type for a PNG photo", async () => {
    const p = png(300, 400);
    const { z } = await open(await buildIForm(template, { ...base, photo: { ...readImageInfo(p)!, bytes: p } }));
    expect(z.file("word/media/gb-photo.png")).toBeTruthy();
    expect(await z.file("[Content_Types].xml")!.async("string")).toMatch(/Extension="png"[^>]*image\/png/);
  });

  it("refuses a template whose rows moved or were filled, instead of writing into the wrong box", async () => {
    const z = await JSZip.loadAsync(template);
    const xml = await z.file("word/document.xml")!.async("string");
    z.file("word/document.xml", xml.replace("Fathers name", "Parent"));
    await expect(buildIForm(await z.generateAsync({ type: "nodebuffer" }), base)).rejects.toThrow(/father/);
    const z2 = await JSZip.loadAsync(template);
    z2.file("word/document.xml", xml.replace(/(Mothers Name<\/w:t><\/w:r><\/w:p><\/w:tc><w:tc>.*?<\/w:pPr>)(<\/w:p>)/s, "$1<w:r><w:t>already</w:t></w:r>$2"));
    await expect(buildIForm(await z2.generateAsync({ type: "nodebuffer" }), base)).rejects.toThrow(/not empty/);
  });

  it("lists what is still missing", () => {
    expect(missingForIForm({ dateOfBirth: null, fatherName: null, motherName: "x", hasPhoto: false })).toEqual(["dateOfBirth", "fatherName", "photo"]);
    expect(missingForIForm({ dateOfBirth: "1990-01-01", fatherName: "a", motherName: "b", hasPhoto: true })).toEqual([]);
  });
});

// ================================================================== HTTP + database
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");
const DB = "gb_test_forms";
const ORIGIN = "https://crm.test";
const PW = "Tr0ub4dor&3-correct-horse";
const withDb = (url: string, name: string, user?: string, pass?: string) => { const u = new URL(url); u.pathname = "/" + name; if (user) { u.username = user; u.password = pass ?? ""; } return u.toString(); };

describe.skipIf(!adminUrl)("candidate details, photo and the Albania I-Form (API + database)", () => {
  let admin: Client, appPool: Pool, authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), carol: randomUUID() };
  const tok: Record<string, string> = {};
  const j = (r: { body: string }) => JSON.parse(r.body);
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
  const mk = (t: string, extra: object = {}) => app.inject({ method: "POST", url: "/api/v1/candidates", headers: { ...bearer(t), "idempotency-key": randomUUID() }, payload: { legalEntityId: E1, givenNames: "Mohammed", familyName: "Ben Salah", sex: "male", ...extra } });
  const photo = (t: string, id: string, body: Buffer, type = "image/jpeg") => app.inject({ method: "POST", url: `/api/v1/candidates/${id}/photo`, headers: { ...bearer(t), "content-type": type }, payload: body });
  const form = (t: string, id: string) => app.inject({ url: `/api/v1/candidates/${id}/i-form`, headers: bearer(t) });
  const status = (t: string, id: string) => app.inject({ url: `/api/v1/candidates/${id}/i-form/status`, headers: bearer(t) });
  const full = { destinationCountry: "AL", dateOfBirth: "1990-01-01", fatherGivenNames: "Ahmed", fatherFamilyName: "Ben Salah", motherGivenNames: "Fatma", motherFamilyName: "Trabelsi" };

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
    for (const [k, id, owner] of [["owner", ids.owner, true], ["alice", ids.alice, false], ["bob", ids.bob, false], ["carol", ids.carol, false]] as const) {
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, `${k}@gb.test`, k, owner]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'*:*','all')", [ids.owner]);
    for (const u of [ids.alice, ids.bob]) for (const p of ["candidate:view", "candidate:create", "candidate:update", "candidate:export"]) await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'created')", [u, p]);
    // Carol may work with candidates but was NOT given permission to export/download personal data.
    for (const p of ["candidate:view", "candidate:create", "candidate:update"]) await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'created')", [ids.carol, p]);

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    const keys = await generateKeyPair("EdDSA", { crv: "Ed25519" });
    app = await buildApp({
      appPool, authPool, jwt: keys, mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 7 * 86_400, refreshAbsoluteSec: 30 * 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of ["owner", "alice", "bob", "carol"]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: { "x-gb-csrf": "1", origin: ORIGIN }, payload: { email: `${k}@gb.test`, password: PW } });
      tok[k] = j(r).accessToken;
    }
  }, 60_000);
  afterAll(async () => { await app?.close(); await appPool?.end(); await authPool?.end(); await admin?.end(); });

  it("stores and returns the new personal details; the country is normalised; bad values are refused", async () => {
    const r = await mk(tok["alice"]!, { ...full, destinationCountry: "al" });
    expect(r.statusCode).toBe(201);
    expect(j(r)).toMatchObject({ dateOfBirth: "1990-01-01", fatherGivenNames: "Ahmed", motherGivenNames: "Fatma", destinationCountry: "AL" });
    const got = j(await app.inject({ url: `/api/v1/candidates/${j(r).id}`, headers: bearer(tok["alice"]!) }));
    expect(got.dateOfBirth).toBe("1990-01-01"); // a plain date: no time-zone shift
    for (const bad of [{ dateOfBirth: "2999-01-01" }, { dateOfBirth: "1899-12-31" }, { dateOfBirth: "2023-02-30" }, { dateOfBirth: "01/02/90" }, { destinationCountry: "ALB" }, { destinationCountry: "1A" }, { fatherGivenNames: "" }, { fatherGivenNames: "x".repeat(121) }]) {
      expect((await mk(tok["alice"]!, bad)).statusCode, JSON.stringify(bad)).toBe(422);
    }
    // Requirement changed (see EXECUTION_DECISIONS_LOG, 2026-12): a day-first date is READ, not refused. Two-digit years and impossible dates still are.
    const dayFirst = await mk(tok["alice"]!, { dateOfBirth: "01/02/1990" });
    expect(dayFirst.statusCode).toBe(201);
    expect(j(dayFirst).dateOfBirth).toBe("1990-02-01");
  });

  it("details can be changed and cleared with optimistic locking", async () => {
    const c = j(await mk(tok["alice"]!, full));
    const set = await app.inject({ method: "PATCH", url: `/api/v1/candidates/${c.id}`, headers: bearer(tok["alice"]!), payload: { version: c.version, motherGivenNames: "Amina", destinationCountry: "RO" } });
    expect(j(set)).toMatchObject({ motherGivenNames: "Amina", destinationCountry: "RO", version: c.version + 1 });
    const clear = await app.inject({ method: "PATCH", url: `/api/v1/candidates/${c.id}`, headers: bearer(tok["alice"]!), payload: { version: c.version + 1, dateOfBirth: null, destinationCountry: null } });
    expect(j(clear)).toMatchObject({ dateOfBirth: null, destinationCountry: null });
    expect((await app.inject({ method: "PATCH", url: `/api/v1/candidates/${c.id}`, headers: bearer(tok["alice"]!), payload: { version: c.version, motherGivenNames: "Stale" } })).statusCode).toBe(409);
  });

  it("profession, nationality and passport expiry are stored, normalised, validated, changed and cleared", async () => {
    const r = await mk(tok["alice"]!, { profession: "  Welder ", nationality: "tn", passportExpiry: "2031-05-20" });
    expect(r.statusCode).toBe(201);
    expect(j(r)).toMatchObject({ profession: "Welder", nationality: "TN", passportExpiry: "2031-05-20" });
    for (const bad of [{ nationality: "TUN" }, { nationality: "1A" }, { profession: "" }, { profession: "x".repeat(121) }, { passportExpiry: "2031-02-30" }, { passportExpiry: "20/05/31" }, { passportExpiry: "1949-12-31" }, { passportExpiry: "2101-01-01" }]) {
      expect((await mk(tok["alice"]!, bad)).statusCode, JSON.stringify(bad)).toBe(422);
    }
    const dayFirstExpiry = await mk(tok["alice"]!, { passportExpiry: "20/05/2031" });
    expect(dayFirstExpiry.statusCode).toBe(201);
    expect(j(dayFirstExpiry).passportExpiry).toBe("2031-05-20");
    const c = j(r);
    const up = j(await app.inject({ method: "PATCH", url: `/api/v1/candidates/${c.id}`, headers: bearer(tok["alice"]!), payload: { version: c.version, profession: "CNC Operator", passportExpiry: null } }));
    expect(up).toMatchObject({ profession: "CNC Operator", passportExpiry: null, nationality: "TN" });
  });

  it("list filters: nationality, destination, profession words and passport status (expired / within 7 months / missing) — combined filters narrow, counts match, others' candidates never leak", async () => {
    const day = (offsetDays: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + offsetDays); return d.toISOString().slice(0, 10); };
    const tag = `Zorbatron${randomUUID().slice(0, 6)}`;
    const mkc = (extra: object) => mk(tok["alice"]!, { profession: tag, ...extra }).then(j);
    const expired = await mkc({ nationality: "TN", destinationCountry: "AL", passportExpiry: day(-40) });
    const soon = await mkc({ nationality: "TN", destinationCountry: "RO", passportExpiry: day(150) });   // about 5 months
    const fine = await mkc({ nationality: "MA", destinationCountry: "AL", passportExpiry: day(400) });   // more than 7 months
    const missing = await mkc({ nationality: "MA", destinationCountry: "AL" });
    await mk(tok["bob"]!, { profession: tag, nationality: "TN", passportExpiry: day(-5) });             // Bob's: must never show for Alice
    const list = async (q: string, t = "alice") => j(await app.inject({ url: `/api/v1/candidates?profession=${tag}&${q}`, headers: bearer(tok[t]!) }));
    const idsOf = (page: any) => page.items.map((x: any) => x.id).sort();
    expect(idsOf(await list(""))).toEqual([expired.id, soon.id, fine.id, missing.id].sort());
    expect(idsOf(await list("passport=expired"))).toEqual([expired.id]);
    expect(idsOf(await list("passport=soon"))).toEqual([soon.id]);
    expect(idsOf(await list("passport=missing"))).toEqual([missing.id]);
    expect(idsOf(await list("nationality=MA"))).toEqual([fine.id, missing.id].sort());
    expect(idsOf(await list("destinationCountry=RO"))).toEqual([soon.id]);
    const both = await list("nationality=TN&destinationCountry=AL");
    expect(idsOf(both)).toEqual([expired.id]);
    expect(both.total).toBe(1);
    expect(idsOf(await list("nationality=ma"))).toEqual([fine.id, missing.id].sort()); // lower-case is normalised: same answer
    // The profession filter matches words inside, case-insensitively, and treats % and _ literally.
    expect((await app.inject({ url: `/api/v1/candidates?profession=${tag.toLowerCase().slice(2, 9)}`, headers: bearer(tok["alice"]!) }).then(j)).items.length).toBeGreaterThanOrEqual(4);
    expect((await app.inject({ url: "/api/v1/candidates?profession=%25", headers: bearer(tok["alice"]!) }).then(j)).items.length).toBe(0);
    // Bob sees only his own candidate under the same filter; the owner sees all five.
    expect((await list("", "bob")).total).toBe(1);
    expect((await list("", "owner")).total).toBe(5);
    for (const bad of ["passport=never", "nationality=TUN", "destinationCountry=1", "profession="]) {
      expect((await app.inject({ url: `/api/v1/candidates?${bad}`, headers: bearer(tok["alice"]!) })).statusCode, bad).toBe(422);
    }
  });

  it("photo: stores versions, serves the latest, ignores an identical re-upload, keeps history", async () => {
    const c = j(await mk(tok["alice"]!, full));
    const p1 = (await real(360, 470, 1)), p2 = (await real(400, 500, 2));
    const a = await photo(tok["alice"]!, c.id, p1);
    expect(a.statusCode).toBe(201);
    expect(j(a)).toMatchObject({ contentType: "image/jpeg", width: 360, height: 470, byteSize: p1.length });
    expect((await photo(tok["alice"]!, c.id, p1)).statusCode).toBe(200); // same picture again: nothing new
    expect((await admin.query("SELECT count(*)::int AS n FROM candidate_photos WHERE candidate_id=$1", [c.id])).rows[0].n).toBe(1);
    expect((await photo(tok["alice"]!, c.id, p2)).statusCode).toBe(201);
    const got = await app.inject({ url: `/api/v1/candidates/${c.id}/photo`, headers: bearer(tok["alice"]!) });
    expect(got.statusCode).toBe(200);
    expect(got.headers["content-type"]).toBe("image/jpeg");
    expect(got.headers["cache-control"]).toBe("no-store");
    expect(Buffer.compare(got.rawPayload, p2)).toBe(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM candidate_photos WHERE candidate_id=$1", [c.id])).rows[0].n).toBe(2); // old version kept
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE action='candidate.photo_added' AND subject_id=$1", [c.id])).rows[0].n).toBe(2);
  });

  it("thumbnail: a small portrait JPEG is made at upload, served to those who may see the candidate, and the original is untouched", async () => {
    const c = j(await mk(tok["alice"]!, full));
    expect((await app.inject({ url: `/api/v1/candidates/${c.id}/photo/thumb`, headers: bearer(tok["alice"]!) })).statusCode).toBe(404); // none yet
    const original = await sharp({ create: { width: 1200, height: 900, channels: 3, background: "#808080", noise: { type: "gaussian" as const, mean: 128, sigma: 60 } } }).jpeg({ quality: 95 }).toBuffer();
    expect((await photo(tok["alice"]!, c.id, original)).statusCode).toBe(201);
    const t = await app.inject({ url: `/api/v1/candidates/${c.id}/photo/thumb`, headers: bearer(tok["alice"]!) });
    expect(t.statusCode).toBe(200);
    expect(t.headers["content-type"]).toBe("image/jpeg");
    const meta = await sharp(t.rawPayload).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(["jpeg", 240, 320]);
    expect(t.rawPayload.length).toBeLessThan(original.length / 4);
    expect(Buffer.compare((await app.inject({ url: `/api/v1/candidates/${c.id}/photo`, headers: bearer(tok["alice"]!) })).rawPayload, original)).toBe(0);
    expect((await app.inject({ url: `/api/v1/candidates/${c.id}/photo/thumb`, headers: bearer(tok["bob"]!) })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/v1/candidates/${c.id}/photo/thumb` })).statusCode).toBe(401);
  });

  it("thumbnail: a phone photo stored sideways (EXIF orientation) comes out upright", async () => {
    // Raw pixels are 400x200: left half red, right half blue. Orientation 6 means "rotate 90° clockwise to display",
    // so on screen the red half is on TOP. Without honouring EXIF the top and bottom of the thumbnail would be the same colour.
    const left = await sharp({ create: { width: 200, height: 200, channels: 3, background: "#ff0000" } }).png().toBuffer();
    const right = await sharp({ create: { width: 200, height: 200, channels: 3, background: "#0000ff" } }).png().toBuffer();
    const sideways = await sharp({ create: { width: 400, height: 200, channels: 3, background: "#000000" } })
      .composite([{ input: left, left: 0, top: 0 }, { input: right, left: 200, top: 0 }]).jpeg({ quality: 95 }).withMetadata({ orientation: 6 }).toBuffer();
    const c = j(await mk(tok["alice"]!, full));
    expect((await photo(tok["alice"]!, c.id, sideways)).statusCode).toBe(201);
    const t = await app.inject({ url: `/api/v1/candidates/${c.id}/photo/thumb`, headers: bearer(tok["alice"]!) });
    const { data, info } = await sharp(t.rawPayload).raw().toBuffer({ resolveWithObject: true });
    const px = (x: number, y: number) => [data[(y * info.width + x) * info.channels]!, data[(y * info.width + x) * info.channels + 2]!];
    const [topR, topB] = px(120, 20), [botR, botB] = px(120, 300);
    expect(topR).toBeGreaterThan(200); expect(topB).toBeLessThan(60);   // red on top
    expect(botB).toBeGreaterThan(200); expect(botR).toBeLessThan(60);   // blue below
  });

  it("a file whose header parses but that cannot be decoded is refused and nothing is stored", async () => {
    const c = j(await mk(tok["alice"]!, full));
    const r = await photo(tok["alice"]!, c.id, jpeg(400, 400)); // header-only JPEG: valid size fields, no picture data
    expect(r.statusCode).toBe(422);
    expect(j(r).error.code).toBe("photo.invalid");
    expect((await admin.query("SELECT count(*)::int AS n FROM candidate_photos WHERE candidate_id=$1", [c.id])).rows[0].n).toBe(0);
  });

  it("the candidate list says which photo to show (null when none) so the screen can fetch the right thumbnail", async () => {
    const c = j(await mk(tok["alice"]!, { ...full, givenNames: "ListPhoto", familyName: "Probe" }));
    const find = async () => j(await app.inject({ url: "/api/v1/candidates?q=ListPhoto", headers: bearer(tok["alice"]!) })).items.find((x: { id: string }) => x.id === c.id);
    expect((await find()).photoId).toBeNull();
    await photo(tok["alice"]!, c.id, await real(360, 470, 7));
    const latest = (await admin.query("SELECT id FROM candidate_photos WHERE candidate_id=$1 ORDER BY uploaded_at DESC, id DESC LIMIT 1", [c.id])).rows[0].id;
    expect((await find()).photoId).toBe(latest);
    await photo(tok["alice"]!, c.id, await real(360, 470, 130)); // clearly different colour (near-identical flat colours encode to identical JPEGs)
    expect((await find()).photoId).not.toBe(latest); // a new upload changes the id, so cached thumbnails refresh
  });

  it("photo: refuses the wrong type, a lying type, a broken/tiny/huge file, and no-body requests", async () => {
    const c = j(await mk(tok["alice"]!, full));
    const t = tok["alice"]!;
    expect(j(await photo(t, c.id, png(300, 300), "image/jpeg")).error.code).toBe("photo.type_mismatch");
    expect(j(await photo(t, c.id, Buffer.from("not an image at all"), "image/jpeg")).error.code).toBe("photo.invalid");
    expect(j(await photo(t, c.id, (await real(50, 50)))).error.code).toBe("photo.too_small");
    expect((await photo(t, c.id, Buffer.from("<svg/>"), "image/svg+xml")).statusCode).toBe(415);
    expect((await app.inject({ method: "POST", url: `/api/v1/candidates/${c.id}/photo`, headers: { ...bearer(t), "content-type": "application/json" }, payload: { a: 1 } })).statusCode).toBe(415);
    const big = Buffer.concat([(await real(500, 500)), Buffer.alloc(3 * 1024 * 1024)]);
    expect((await photo(t, c.id, big)).statusCode).toBe(413);
    expect((await admin.query("SELECT count(*)::int AS n FROM candidate_photos WHERE candidate_id=$1", [c.id])).rows[0].n).toBe(0);
    expect((await app.inject({ url: `/api/v1/candidates/${c.id}/photo`, headers: bearer(t) })).statusCode).toBe(404); // none yet
  });

  it("photo: another staff member cannot read or add photos to it; anonymous requests are refused; history cannot be rewritten", async () => {
    const c = j(await mk(tok["alice"]!, full));
    await photo(tok["alice"]!, c.id, (await real(360, 470)));
    expect((await app.inject({ url: `/api/v1/candidates/${c.id}/photo`, headers: bearer(tok["bob"]!) })).statusCode).toBe(404);
    expect((await photo(tok["bob"]!, c.id, (await real(360, 470, 9)))).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/v1/candidates/${c.id}/photo` })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: `/api/v1/candidates/${c.id}/photo`, headers: { "content-type": "image/jpeg" }, payload: (await real(360, 470)) })).statusCode).toBe(401);
    const cl = await appPool.connect();
    try {
      await cl.query("BEGIN"); await cl.query("SELECT set_config('app.actor_id',$1,true)", [ids.alice]);
      await expect(cl.query("UPDATE candidate_photos SET width=1")).rejects.toThrow();
      await cl.query("ROLLBACK"); await cl.query("BEGIN"); await cl.query("SELECT set_config('app.actor_id',$1,true)", [ids.alice]);
      await expect(cl.query("DELETE FROM candidate_photos")).rejects.toThrow();
    } finally { await cl.query("ROLLBACK"); cl.release(); }
    expect((await app.inject({ url: `/api/v1/candidates/${c.id}/photo`, headers: bearer(tok["owner"]!) })).statusCode).toBe(200); // the owner sees everything
  });

  it("I-Form: Albania only — other destinations and unset destinations are refused", async () => {
    for (const extra of [{ destinationCountry: "RO" }, { destinationCountry: undefined }]) {
      const c = j(await mk(tok["alice"]!, { ...full, ...extra }));
      expect(j(await status(tok["alice"]!, c.id))).toMatchObject({ applicable: false, canDownload: false });
      const r = await form(tok["alice"]!, c.id);
      expect(r.statusCode).toBe(422);
      expect(j(r).error.code).toBe("iform.not_applicable");
    }
  });

  it("I-Form: downloads a Word file with the candidate's name, father, mother, age and photo, and records the download", async () => {
    const c = j(await mk(tok["alice"]!, { ...full, givenNames: "Mohammed Amine", familyName: "Ben Salah" }));
    await photo(tok["alice"]!, c.id, (await real(360, 470, 3)));
    expect(j(await status(tok["alice"]!, c.id))).toEqual({ applicable: true, destinationCountry: "AL", canDownload: true, missing: [] });
    const r = await form(tok["alice"]!, c.id);
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("wordprocessingml.document");
    expect(r.headers["content-disposition"]).toBe(`attachment; filename="I-Form_${c.fileNo}.docx"`);
    expect(r.headers["cache-control"]).toBe("no-store");
    const z = await JSZip.loadAsync(r.rawPayload);
    const xml = await z.file("word/document.xml")!.async("string");
    const yearNow = Number(new Intl.DateTimeFormat("en", { timeZone: "Europe/Tirane", year: "numeric" }).format(new Date()));
    expect(xml).toContain("Mohammed Amine Ben Salah");
    expect(xml).toContain(">Ahmed<");
    expect(xml).toContain(">Fatma<");
    expect(xml).toContain(`>${yearNow - 1990}<`); // born 1 January 1990
    // marked as a draft at the very top, before the template's own first paragraph, until the official form is supplied (D-44)
    expect(xml).toContain("DRAFT – NOT OFFICIAL FORM");
    expect(xml.indexOf("DRAFT – NOT OFFICIAL FORM")).toBeLessThan(xml.indexOf("Mohammed Amine Ben Salah"));
    expect(xml).toContain('<w:body><w:p><w:pPr><w:jc w:val="center"/>');
    expect((await z.file("word/media/gb-photo.jpg")!.async("nodebuffer")).equals((await real(360, 470, 3)))).toBe(true);
    const a = (await admin.query("SELECT actor_id FROM audit_events WHERE action='candidate.iform_downloaded' AND subject_id=$1", [c.id])).rows;
    expect(a).toHaveLength(1);
    expect(a[0].actor_id).toBe(ids.alice);
  });

  it("I-Form: missing data is reported and left blank, never invented", async () => {
    const c = j(await mk(tok["alice"]!, { destinationCountry: "AL" })); // nothing but a name and the destination
    expect(j(await status(tok["alice"]!, c.id)).missing).toEqual(["dateOfBirth", "fatherName", "motherName", "photo"]);
    const r = await form(tok["alice"]!, c.id);
    expect(r.statusCode).toBe(200);
    const xml = await (await JSZip.loadAsync(r.rawPayload)).file("word/document.xml")!.async("string");
    expect(xml).toContain("Mohammed Ben Salah");
    expect(xml).not.toContain("Age:");
    expect(xml).not.toContain("<w:drawing>");
    expect((await admin.query("SELECT detail FROM audit_events WHERE action='candidate.iform_downloaded' AND subject_id=$1", [c.id])).rows[0].detail.missing).toEqual(["dateOfBirth", "fatherName", "motherName", "photo"]);
  });

  it("I-Form: a supplementary section lists the dates, the parents' given AND family names, the spouse and the children, and prints \"Missing / Required\" in red for what is not recorded", async () => {
    const c = j(await mk(tok["alice"]!, { ...full, nationality: "TN", profession: "Welder", passportExpiry: "2031-05-20" }));
    await admin.query("INSERT INTO family_members (candidate_id, relation, given_names, family_name, dob, creator_user_id) VALUES ($1,'spouse','Amina','Ben Salah','1992-02-03',$2), ($1,'child','Yassine','Ben Salah','2018-07-09',$2), ($1,'child','Lina','Ben Salah','2020-11-30',$2)", [c.id, ids.alice]);
    await admin.query("INSERT INTO family_members (candidate_id, relation, given_names, creator_user_id, archived_at) VALUES ($1,'child','Archived Child',$2, now())", [c.id, ids.alice]);
    const xml = await (await JSZip.loadAsync((await form(tok["alice"]!, c.id)).rawPayload)).file("word/document.xml")!.async("string");
    const text = [...xml.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join("|");
    expect(text).toContain("Supplementary information from the CRM");
    for (const expected of ["1990-01-01", "TN", "Welder", "2031-05-20", "Given names: Ahmed", "Family name: Ben Salah", "Given names: Fatma", "Family name: Trabelsi",
      "Amina Ben Salah (born 1992-02-03)", "Yassine Ben Salah (born 2018-07-09)", "Lina Ben Salah (born 2020-11-30)"]) expect(text, expected).toContain(expected);
    expect(text).not.toContain("Archived Child");                                   // an archived family member is not printed
    expect(text).toContain("Photo size: the template text says 47 mm x 36 mm");      // the size conflict is stated, not silently resolved
    // The things the CRM does not record are shown as missing, in red, every time.
    const missingRows = (xml.match(/<w:color w:val="B91C1C"\/><\/w:rPr><w:t xml:space="preserve">Missing \/ Required</g) ?? []).length;
    expect(missingRows).toBe(2);                                                    // previous visas and previous residences only
    expect(text).toContain("The CRM does not record these yet.");
  });

  it("I-Form: with nothing recorded the form says Missing / Required for each item, and 'None recorded' for children, never an empty box that looks like 'none'", async () => {
    const c = j(await mk(tok["alice"]!, { destinationCountry: "AL" }));
    const xml = await (await JSZip.loadAsync((await form(tok["alice"]!, c.id)).rawPayload)).file("word/document.xml")!.async("string");
    const missing = (xml.match(/Missing \/ Required</g) ?? []).length;
    expect(missing).toBe(9);          // dob, nationality, profession, passport expiry, father, mother, spouse, previous visas, previous residences
    expect(xml).toContain("None recorded. Confirm with the applicant.");
    expect(xml).toContain("An empty list is not proof that there are no children.");
  });

  it("I-Form: a hostile name stays plain text in the Word file (no markup is injected through a family member's name)", async () => {
    const c = j(await mk(tok["alice"]!, full));
    await admin.query("INSERT INTO family_members (candidate_id, relation, given_names, family_name, creator_user_id) VALUES ($1,'spouse',$2,'X',$3)", [c.id, `</w:t></w:r></w:p><w:p><w:r><w:t>INJECTED & "quoted"`, ids.alice]);
    const r = await form(tok["alice"]!, c.id);
    expect(r.statusCode).toBe(200);
    const xml = await (await JSZip.loadAsync(r.rawPayload)).file("word/document.xml")!.async("string");
    expect(xml).not.toContain("<w:t>INJECTED");
    expect(xml).toContain("&lt;/w:t&gt;&lt;/w:r&gt;");
    expect(xml).toContain("&amp; &quot;quoted&quot;");
  });

  it("I-Form: needs the export permission; others' candidates stay hidden; sign-in required; the owner can always download", async () => {
    const c = j(await mk(tok["carol"]!, full)); // Carol owns this record but may not export
    expect((await form(tok["carol"]!, c.id)).statusCode).toBe(403);
    expect(j(await status(tok["carol"]!, c.id)).canDownload).toBe(false);
    const a = j(await mk(tok["alice"]!, full));
    expect((await form(tok["bob"]!, a.id)).statusCode).toBe(404);
    expect((await status(tok["bob"]!, a.id)).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/v1/candidates/${a.id}/i-form` })).statusCode).toBe(401);
    expect((await form(tok["owner"]!, a.id)).statusCode).toBe(200);
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE action='candidate.iform_downloaded' AND subject_id=$1", [c.id])).rows[0].n).toBe(0); // a refused download is not logged as one
  });
});
