import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { rekeyPassports } from "./pii-rekey";
import { decrypt, derivePiiKeys, identifierHash } from "./security";
import { hashPassword, normalizePassportNumber } from "./security";

// Candidate contacts, passports and family on a real PostgreSQL, through the HTTP API, as the app role (RLS applies).
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_cdetails";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe("passport number normalization", () => {
  it("upper-cases, drops spaces and dashes, and refuses odd input", () => {
    expect(normalizePassportNumber(" ab-12 3456 ")).toBe("AB123456");
    expect(normalizePassportNumber("12")).toBeNull();
    expect(normalizePassportNumber("AB12#456")).toBeNull();
  });
});

describe.skipIf(!adminUrl)("API: candidate details", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // alice: manages her candidates, may read full passport numbers and verify passports. bob: manages his own,
  // masked numbers only. viewer: sees every candidate, changes nothing.
  const ids = { alice: randomUUID(), bob: randomUUID(), viewer: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { alice: "", bob: "", viewer: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object, key: string = randomUUID()) =>
    app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": key }), payload: body });
  const get = (who: Who, url: string) => app.inject({ url, headers: h(who) });
  const patch = (who: Who, url: string, payload: object) => app.inject({ method: "PATCH", url, headers: h(who), payload });
  const newCandidate = async (who: Who) =>
    j(await post(who, "/api/v1/candidates", { legalEntityId: E1, givenNames: "Arben", familyName: `Hoxha ${randomUUID().slice(0, 4)}` })).id as string;
  const pnum = () => `X${Math.floor(Math.random() * 1e9).toString().padStart(9, "0")}`;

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
      await admin.query("INSERT INTO users (id, email, display_name, mfa_required) VALUES ($1,$2,$3,false)", [id, `${k}@det.test`, k]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string, kind: string) =>
      admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,$3)", [u, p, kind]);
    for (const u of [ids.alice, ids.bob]) for (const p of ["candidate:view", "candidate:create", "candidate:update"]) await grant(u, p, "created");
    await grant(ids.alice, "candidate:view_identity", "created");
    await grant(ids.alice, "candidate:verify", "created");
    await grant(ids.viewer, "candidate:view", "all");

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000, passportReveals: 3 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@det.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  it("requires authentication and hides other staff's candidates (404)", async () => {
    const c = await newCandidate("alice");
    expect((await app.inject({ url: `/api/v1/candidates/${c}/details` })).statusCode).toBe(401);
    expect((await get("bob", `/api/v1/candidates/${c}/details`)).statusCode).toBe(404);
    expect((await post("bob", `/api/v1/candidates/${c}/contacts`, { kind: "phone", value: "+355 69 123 4567" })).statusCode).toBe(404);
    expect((await post("bob", `/api/v1/candidates/${c}/passports`, { number: pnum(), issuingCountry: "AL", expiryDate: "2031-01-01" })).statusCode).toBe(404);
    expect((await post("bob", `/api/v1/candidates/${c}/family`, { relation: "spouse", givenNames: "Ilir" })).statusCode).toBe(404);
  });

  it("adds contacts in normalized form, keeps one primary per kind, flags the same number on another candidate", async () => {
    const c1 = await newCandidate("alice");
    const c2 = await newCandidate("alice");
    const a = await post("alice", `/api/v1/candidates/${c1}/contacts`, { kind: "phone", value: "00355 (69) 123-4567", isPrimary: true });
    expect(a.statusCode).toBe(201);
    expect(j(a)).toMatchObject({ kind: "phone", valueNormalized: "+355691234567", isPrimary: true, scope: "personal", otherCandidatesWithSameValue: 0 });
    const b = j(await post("alice", `/api/v1/candidates/${c1}/contacts`, { kind: "phone", value: "+49 151 2345678", isPrimary: true }));
    expect(b.isPrimary).toBe(true);
    const e = j(await post("alice", `/api/v1/candidates/${c1}/contacts`, { kind: "email", value: " Arben.H@Example.COM " }));
    expect(e.valueNormalized).toBe("arben.h@example.com");
    // a phone not in international form, a broken e-mail
    expect((await post("alice", `/api/v1/candidates/${c1}/contacts`, { kind: "phone", value: "0691234567" })).statusCode).toBe(422);
    expect((await post("alice", `/api/v1/candidates/${c1}/contacts`, { kind: "email", value: "not-an-email" })).statusCode).toBe(422);
    // same phone on a second candidate: allowed, but flagged
    const dup = j(await post("alice", `/api/v1/candidates/${c2}/contacts`, { kind: "whatsapp", value: "+355691234567" }));
    expect(dup.otherCandidatesWithSameValue).toBe(0); // different kind
    const dup2 = j(await post("alice", `/api/v1/candidates/${c2}/contacts`, { kind: "phone", value: "+355 691 234 567" }));
    expect(dup2.otherCandidatesWithSameValue).toBe(1);

    const d = j(await get("alice", `/api/v1/candidates/${c1}/details`));
    const phones = d.contacts.filter((x: any) => x.kind === "phone");
    expect(phones).toHaveLength(2);
    expect(phones.filter((x: any) => x.isPrimary).map((x: any) => x.id)).toEqual([b.id]);
    expect(d.can).toEqual({ edit: true, revealPassportNumber: true, verifyPassport: true });
    // the audit trail records the kind, never the number
    const au = await admin.query("SELECT detail FROM audit_events WHERE action='candidate.contact_added' AND subject_id=$1", [c1]);
    expect(au.rows).toHaveLength(3);
    expect(JSON.stringify(au.rows)).not.toContain("4567");
  });

  it("edits and archives a contact with optimistic locking; viewers cannot change it", async () => {
    const c = await newCandidate("alice");
    const ct = j(await post("alice", `/api/v1/candidates/${c}/contacts`, { kind: "phone", value: "+355 69 000 1111" }));
    expect((await patch("viewer", `/api/v1/candidates/${c}/contacts/${ct.id}`, { version: 1, scope: "agency_official" })).statusCode).toBe(403);
    const u = await patch("alice", `/api/v1/candidates/${c}/contacts/${ct.id}`, { version: 1, value: "+355 69 000 2222", isPrimary: true });
    expect(u.statusCode).toBe(200);
    expect(j(u)).toMatchObject({ valueNormalized: "+355690002222", isPrimary: true, version: 2 });
    const stale = await patch("alice", `/api/v1/candidates/${c}/contacts/${ct.id}`, { version: 1, scope: "agency_official" });
    expect(stale.statusCode).toBe(409);
    expect(j(stale).error.currentVersion).toBe(2);
    expect((await patch("alice", `/api/v1/candidates/${c}/contacts/${ct.id}`, { version: 2, archived: true })).statusCode).toBe(200);
    expect(j(await get("alice", `/api/v1/candidates/${c}/details`)).contacts).toHaveLength(0);
    // a viewer sees the candidate's details but gets no edit rights
    expect(j(await get("viewer", `/api/v1/candidates/${c}/details`)).can).toEqual({ edit: false, revealPassportNumber: false, verifyPassport: false });
  });

  it("stores passport numbers encrypted, shows them masked, and reveals them only to permitted staff with an audit entry", async () => {
    const c = await newCandidate("alice");
    const num = pnum();
    const r = await post("alice", `/api/v1/candidates/${c}/passports`, { number: num.toLowerCase(), issuingCountry: "al", authority: "MPB", issueDate: "2021-05-01", expiryDate: "2031-04-30" });
    expect(r.statusCode).toBe(201);
    const p = j(r);
    expect(p).toMatchObject({ issuingCountry: "AL", numberMasked: `•••• ${num.slice(-4)}`, issueDate: "2021-05-01", expiryDate: "2031-04-30",
      verificationStatus: "unverified", isCurrent: true, expired: false });
    expect(JSON.stringify(p)).not.toContain(num);
    const raw = await admin.query("SELECT number_enc, number_hash FROM passports WHERE id=$1", [p.id]);
    expect(raw.rows[0].number_enc).not.toContain(num);
    expect(raw.rows[0].number_hash).toMatch(/^[0-9a-f]{64}$/);

    const shown = await get("alice", `/api/v1/candidates/${c}/passports/${p.id}/number`);
    expect(shown.statusCode).toBe(200);
    expect(j(shown).number).toBe(num);
    const au = await admin.query("SELECT actor_id FROM audit_events WHERE action='candidate.passport_number_viewed' AND subject_id=$1", [c]);
    expect(au.rows).toEqual([{ actor_id: ids.alice }]);
    expect((await get("viewer", `/api/v1/candidates/${c}/passports/${p.id}/number`)).statusCode).toBe(403);
    expect((await get("bob", `/api/v1/candidates/${c}/passports/${p.id}/number`)).statusCode).toBe(404);
    // each user may reveal only a few numbers an hour (3 in this test): a stolen session cannot harvest them (audit S-08)
    for (let i = 0; i < 2; i++) expect((await get("alice", `/api/v1/candidates/${c}/passports/${p.id}/number`)).statusCode).toBe(200);
    expect((await get("alice", `/api/v1/candidates/${c}/passports/${p.id}/number`)).statusCode).toBe(429);
    expect((await get("bob", `/api/v1/candidates/${c}/passports/${p.id}/number`)).statusCode).toBe(404); // counted per user
    // the idempotency record never holds the clear number either
    const idem = await admin.query("SELECT request_hash, response::text AS r FROM idempotency_keys WHERE route LIKE '%/passports'");
    expect(JSON.stringify(idem.rows)).not.toContain(num);
  });

  it("refuses the same passport number twice (any candidate) and keeps one current passport per candidate", async () => {
    const c1 = await newCandidate("alice");
    const c2 = await newCandidate("bob");
    const num = pnum();
    const first = j(await post("alice", `/api/v1/candidates/${c1}/passports`, { number: num, issuingCountry: "AL", expiryDate: "2030-01-01" }));
    const dupe = await post("bob", `/api/v1/candidates/${c2}/passports`, { number: `${num.slice(0, 3)} ${num.slice(3)}`, issuingCountry: "AL", expiryDate: "2030-01-01" });
    expect(dupe.statusCode).toBe(409);
    expect(j(dupe).error.code).toBe("duplicate.possible"); // Alice's candidate is hidden from Bob: fixed BR-02 answer
    // same number from another country is a different passport
    expect((await post("bob", `/api/v1/candidates/${c2}/passports`, { number: num, issuingCountry: "XK", expiryDate: "2030-01-01" })).statusCode).toBe(201);
    // a renewal becomes current; the old one stays on file, not current
    const renewal = j(await post("alice", `/api/v1/candidates/${c1}/passports`, { number: pnum(), issuingCountry: "AL", expiryDate: "2036-01-01" }));
    const d = j(await get("alice", `/api/v1/candidates/${c1}/details`));
    expect(d.passports.map((x: any) => [x.id, x.isCurrent])).toEqual([[renewal.id, true], [first.id, false]]);
    // validation: expiry before issue, issue in the future, bad number
    expect((await post("alice", `/api/v1/candidates/${c1}/passports`, { number: pnum(), issuingCountry: "AL", issueDate: "2030-01-01", expiryDate: "2029-01-01" })).statusCode).toBe(422);
    expect((await post("alice", `/api/v1/candidates/${c1}/passports`, { number: pnum(), issuingCountry: "AL", issueDate: "2999-01-01", expiryDate: "3009-01-01" })).statusCode).toBe(422);
    expect((await post("alice", `/api/v1/candidates/${c1}/passports`, { number: "AB#12345", issuingCountry: "AL", expiryDate: "2030-01-01" })).statusCode).toBe(422);
  });

  it("verifies passports only with candidate:verify; changing printed data sends a passport back to unverified", async () => {
    const ca = await newCandidate("alice");
    const pa = j(await post("alice", `/api/v1/candidates/${ca}/passports`, { number: pnum(), issuingCountry: "AL", expiryDate: "2032-01-01" }));
    const v = await patch("alice", `/api/v1/candidates/${ca}/passports/${pa.id}`, { version: 1, verificationStatus: "verified" });
    expect(v.statusCode).toBe(200);
    expect(j(v)).toMatchObject({ verificationStatus: "verified", verifiedBy: ids.alice, version: 2 });
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE action='candidate.passport_verified' AND subject_id=$1", [ca])).rows[0].n).toBe(1);
    const ch = await patch("alice", `/api/v1/candidates/${ca}/passports/${pa.id}`, { version: 2, expiryDate: "2033-01-01" });
    expect(j(ch)).toMatchObject({ verificationStatus: "unverified", verifiedBy: null, expiryDate: "2033-01-01" });

    const cb = await newCandidate("bob");
    const pb = j(await post("bob", `/api/v1/candidates/${cb}/passports`, { number: pnum(), issuingCountry: "AL", expiryDate: "2032-01-01" }));
    const denied = await patch("bob", `/api/v1/candidates/${cb}/passports/${pb.id}`, { version: 1, verificationStatus: "verified" });
    expect(denied.statusCode).toBe(403);
    // bob can still correct the data he entered
    expect((await patch("bob", `/api/v1/candidates/${cb}/passports/${pb.id}`, { version: 1, authority: "MPB Tirana" })).statusCode).toBe(200);
  });

  it("flags expired and soon-expiring passports", async () => {
    const c = await newCandidate("alice");
    const soon = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    const p1 = j(await post("alice", `/api/v1/candidates/${c}/passports`, { number: pnum(), issuingCountry: "AL", expiryDate: "2020-01-01", isCurrent: false }));
    const p2 = j(await post("alice", `/api/v1/candidates/${c}/passports`, { number: pnum(), issuingCountry: "AL", expiryDate: soon }));
    expect([p1.expired, p1.expiresSoon]).toEqual([true, false]);
    expect([p2.expired, p2.expiresSoon]).toEqual([false, true]);
  });

  it("keeps a suggested passport expiry marked as unchecked until someone confirms it; verifying confirms it; old rows stay confirmed", async () => {
    const c = await newCandidate("alice");
    // Issue 11/10/2026 -> suggested expiry 11/10/2031, sent as not yet checked.
    const p = j(await post("alice", `/api/v1/candidates/${c}/passports`, { number: pnum(), issuingCountry: "AL", issueDate: "2026-10-11", expiryDate: "2031-10-11", expiryConfirmed: false }));
    expect(p).toMatchObject({ issueDate: "2026-10-11", expiryDate: "2031-10-11", expiryConfirmed: false });
    // The candidate's list date is the same saved expiry (no second copy of the rule).
    expect(j(await get("alice", `/api/v1/candidates/${c}`)).passportExpiry).toBe("2031-10-11");
    // Correcting the expiry to match the passport, then confirming it: both stick.
    const fixed = j(await patch("alice", `/api/v1/candidates/${c}/passports/${p.id}`, { version: p.version, expiryDate: "2031-10-10", expiryConfirmed: true }));
    expect(fixed).toMatchObject({ expiryDate: "2031-10-10", expiryConfirmed: true });
    expect(j(await get("alice", `/api/v1/candidates/${c}/details`)).passports[0]).toMatchObject({ expiryDate: "2031-10-10", expiryConfirmed: true });
    // Verifying a passport also confirms a suggested expiry.
    const p2 = j(await post("alice", `/api/v1/candidates/${c}/passports`, { number: pnum(), issuingCountry: "AL", issueDate: "2024-02-29", expiryDate: "2029-02-28", expiryConfirmed: false, isCurrent: false }));
    const v = j(await patch("alice", `/api/v1/candidates/${c}/passports/${p2.id}`, { version: p2.version, verificationStatus: "verified" }));
    expect(v).toMatchObject({ verificationStatus: "verified", expiryConfirmed: true });
    // Passports sent without the flag (typed from the passport, and every row before this change) count as confirmed.
    const p3 = j(await post("alice", `/api/v1/candidates/${c}/passports`, { number: pnum(), issuingCountry: "AL", expiryDate: "2030-05-05", isCurrent: false }));
    expect(p3.expiryConfirmed).toBe(true);
  });

  it("records spouse, children and siblings (parents stay on the candidate), no future birth dates, archive instead of delete", async () => {
    const c = await newCandidate("alice");
    expect((await post("alice", `/api/v1/candidates/${c}/family`, { relation: "father", givenNames: "Ilir" })).statusCode).toBe(422);
    const f = await post("alice", `/api/v1/candidates/${c}/family`, { relation: "spouse", givenNames: "Mira", familyName: "Hoxha", dob: "1990-03-02", gender: "female", asPrinted: true });
    expect(f.statusCode).toBe(201);
    expect(j(f)).toMatchObject({ relation: "spouse", givenNames: "Mira", dob: "1990-03-02", asPrinted: true, inCare: false });
    const kid1 = j(await post("alice", `/api/v1/candidates/${c}/family`, { relation: "child", givenNames: "Era", dob: "2015-07-01", inCare: true }));
    await post("alice", `/api/v1/candidates/${c}/family`, { relation: "child", givenNames: "Dren", dob: "2012-01-01" });
    expect((await post("alice", `/api/v1/candidates/${c}/family`, { relation: "child", givenNames: "Future", dob: "2999-01-01" })).statusCode).toBe(422);
    await post("alice", `/api/v1/candidates/${c}/family`, { relation: "sibling", givenNames: "Drita" });
    const d = j(await get("alice", `/api/v1/candidates/${c}/details`));
    expect(d.family.map((x: any) => x.givenNames)).toEqual(["Mira", "Dren", "Era", "Drita"]);
    expect((await patch("bob", `/api/v1/candidates/${c}/family/${kid1.id}`, { version: 1, inCare: false })).statusCode).toBe(404);
    const arch = await patch("alice", `/api/v1/candidates/${c}/family/${kid1.id}`, { version: 1, archived: true });
    expect(arch.statusCode).toBe(200);
    expect(j(await get("alice", `/api/v1/candidates/${c}/details`)).family).toHaveLength(3);
    expect((await admin.query("SELECT count(*)::int AS n FROM family_members WHERE id=$1", [kid1.id])).rows[0].n).toBe(1);
  });

  it("copies the current passport's expiry onto the candidate (used by the list filters)", async () => {
    const c = await newCandidate("alice");
    const r = await post("alice", `/api/v1/candidates/${c}/passports`, { number: pnum(), issuingCountry: "AL", expiryDate: "2031-05-01" });
    expect(r.statusCode).toBe(201);
    expect(j(await get("alice", `/api/v1/candidates/${c}`)).passportExpiry).toBe("2031-05-01");
    const p = j(r);
    expect((await patch("alice", `/api/v1/candidates/${c}/passports/${p.id}`, { version: p.version, expiryDate: "2032-06-01" })).statusCode).toBe(200);
    expect(j(await get("alice", `/api/v1/candidates/${c}`)).passportExpiry).toBe("2032-06-01");
    // A non-current (old) passport does not change it.
    await post("alice", `/api/v1/candidates/${c}/passports`, { number: pnum(), issuingCountry: "AL", expiryDate: "2020-01-01", isCurrent: false });
    expect(j(await get("alice", `/api/v1/candidates/${c}`)).passportExpiry).toBe("2032-06-01");
  });

  it("BR-02: a duplicate on a candidate the caller cannot see gives only the fixed message (no name, owner or count)", async () => {
    const mine = await newCandidate("alice");
    const theirs = await newCandidate("bob");
    const number = pnum();
    expect((await post("alice", `/api/v1/candidates/${mine}/contacts`, { kind: "phone", value: "+355 69 777 8899" })).statusCode).toBe(201);
    expect((await post("alice", `/api/v1/candidates/${mine}/passports`, { number, issuingCountry: "AL", expiryDate: "2031-01-01" })).statusCode).toBe(201);

    const c = await post("bob", `/api/v1/candidates/${theirs}/contacts`, { kind: "phone", value: "+355697778899" });
    expect(c.statusCode).toBe(201);
    expect(j(c)).toMatchObject({ otherCandidatesWithSameValue: 0, possibleDuplicateElsewhere: true });

    const p = await post("bob", `/api/v1/candidates/${theirs}/passports`, { number, issuingCountry: "AL", expiryDate: "2031-01-01" });
    expect(p.statusCode).toBe(409);
    expect(j(p).error.code).toBe("duplicate.possible");
    expect(j(p).error.message).toBe("An existing candidate record may already exist. Please contact administration.");
    expect(p.body).not.toContain(mine);
    expect(p.body).not.toContain("alice");

    // Alice, who can see both of her own candidates, gets the plain answers.
    const other = await newCandidate("alice");
    const same = await post("alice", `/api/v1/candidates/${other}/passports`, { number, issuingCountry: "AL", expiryDate: "2031-01-01" });
    expect(j(same).error.code).toBe("conflict.passport_duplicate");
    const ac = j(await post("alice", `/api/v1/candidates/${other}/contacts`, { kind: "phone", value: "+355697778899" }));
    expect(ac).toMatchObject({ otherCandidatesWithSameValue: 1, possibleDuplicateElsewhere: true }); // Bob's copy stays a yes/no
  });

  it("replays a create with the same Idempotency-Key", async () => {
    const c = await newCandidate("alice");
    const key = randomUUID();
    const body = { relation: "spouse", givenNames: "Mira" };
    const a = await post("alice", `/api/v1/candidates/${c}/family`, body, key);
    const b = await post("alice", `/api/v1/candidates/${c}/family`, body, key);
    expect(b.headers["idempotency-replayed"]).toBe("true");
    expect(j(b).id).toBe(j(a).id);
  });

  it("moves every passport number to a new key without changing anything else, and back again (audit A7)", async () => {
    const oldKey = Buffer.alloc(32, 9); // the API above runs without its own PII key: the MFA key is the master
    const newKey = Buffer.alloc(32, 7);
    const snap = async () => (await admin.query(
      "SELECT id, number_enc, number_hash, verification_status, verified_by, updated_at, version FROM passports ORDER BY id")).rows;
    const before = await snap();
    expect(before.length).toBeGreaterThan(1);
    const dupReviews = (await admin.query("SELECT count(*)::int AS n FROM duplicate_reviews")).rows[0].n;

    // a wrong old key is refused before anything is written
    await expect(rekeyPassports(admin, Buffer.alloc(32, 1), newKey, true)).rejects.toThrow(/OLD key does not open/);
    expect(await snap()).toEqual(before);
    // dry run: proves the old key opens every row, writes nothing
    expect(await rekeyPassports(admin, oldKey, newKey, false)).toEqual({ rows: before.length, applied: false });
    expect(await snap()).toEqual(before);

    expect(await rekeyPassports(admin, oldKey, newKey, true)).toEqual({ rows: before.length, applied: true });
    const after = await snap();
    const nk = derivePiiKeys(newKey);
    for (const [i, r] of after.entries()) {
      const was = before[i];
      expect(r.number_enc).not.toBe(was.number_enc);
      expect(r.number_hash).not.toBe(was.number_hash);
      // the same number, now under the new key; nothing else moved
      expect(decrypt(nk.enc, r.number_enc)).toBe(decrypt(derivePiiKeys(oldKey).enc, was.number_enc));
      expect(identifierHash(nk.mac, "passport", decrypt(nk.enc, r.number_enc))).toBe(r.number_hash);
      expect({ ...r, number_enc: 0, number_hash: 0 }).toEqual({ ...was, number_enc: 0, number_hash: 0 });
    }
    expect((await admin.query("SELECT count(*)::int AS n FROM duplicate_reviews")).rows[0].n).toBe(dupReviews);
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE action='pii.rekeyed'")).rows[0].n).toBe(1);

    // an API given the new key reads the numbers; the triggers are back on (a printed-data edit still resets verification)
    const keyed = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), piiKey: newKey, now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000, passportReveals: 1000 }, logger: false,
    });
    try {
      const at = j(await keyed.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: "alice@det.test", password: PW } })).accessToken;
      const own = (await admin.query("SELECT p.id, p.candidate_id FROM passports p JOIN candidates c ON c.id=p.candidate_id WHERE c.creator_user_id=$1 AND c.archived_at IS NULL AND p.archived_at IS NULL LIMIT 1", [ids.alice])).rows[0];
      const shown = await keyed.inject({ url: `/api/v1/candidates/${own.candidate_id}/passports/${own.id}/number`, headers: { authorization: `Bearer ${at}` } });
      expect(shown.statusCode, shown.body).toBe(200);
      expect(j(shown).number).toMatch(/^[A-Z0-9]{5,20}$/);
    } finally {
      await keyed.close();
    }
    const trig = (await admin.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid='passports'::regclass AND NOT tgisinternal AND tgenabled='D'")).rows[0].n;
    expect(trig).toBe(0);

    // reversible: swap the keys
    await rekeyPassports(admin, newKey, oldKey, true);
    const back = await snap();
    for (const [i, r] of back.entries()) expect(r.number_hash).toBe(before[i].number_hash);
  });
});
