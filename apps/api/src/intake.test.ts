import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { mrzCheckDigit } from "@globe-bridge/workflows";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Reading a passport's machine-readable zone (phase B, local reader): it compares and suggests, it never writes, and it never overwrites
// what a person already entered.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_intake";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";
const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

/** A synthetic Albanian passport zone for "ELIRA TESTI", built with the published check-digit rule. */
function zone(o: { number?: string; dob?: string; exp?: string; surname?: string; given?: string } = {}): string {
  const c = (s: string) => String(mrzCheckDigit(s));
  const l1 = ("P<ALB" + (o.surname ?? "TESTI") + "<<" + (o.given ?? "ELIRA")).padEnd(44, "<");
  const num = (o.number ?? "BA1234567").padEnd(9, "<");
  const dob = o.dob ?? "010203", exp = o.exp ?? "310915", personal = "".padEnd(14, "<");
  const body = num + c(num) + "ALB" + dob + c(dob) + "F" + exp + c(exp) + personal + c(personal);
  const composite = c(body.slice(0, 10) + body.slice(13, 20) + body.slice(21, 43));
  return l1 + "\n" + body + composite;
}

describe.skipIf(!adminUrl)("API: passport zone reading", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // alice: changes her own candidates and sees identity. bob: changes his own, no identity. carol: like alice, a different person. viewer: sees all, changes nothing.
  const ids = { alice: randomUUID(), bob: randomUUID(), carol: randomUUID(), viewer: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { alice: "", bob: "", carol: "", viewer: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object) => app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": randomUUID() }), payload: body });
  const patch = (who: Who, url: string, payload: object) => app.inject({ method: "PATCH", url, headers: h(who), payload });
  const read = (who: Who, cand: string, mrz: string) => app.inject({ method: "POST", url: `/api/v1/candidates/${cand}/intake/passport-mrz`, headers: h(who), payload: { mrz } });
  const newCand = async (who: Who, given = "Elira", family = "Testi") =>
    j(await post(who, "/api/v1/candidates", { legalEntityId: E1, givenNames: given, familyName: family })).id as string;
  const byField = (r: { body: string }, f: string) => (j(r).suggestions as Array<Record<string, any>>).find((s) => s.field === f)!;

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
      await admin.query("INSERT INTO users (id, email, display_name) VALUES ($1,$2,$3)", [id, `${k}@intake.test`, k]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string, kind: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,$3)", [u, p, kind]);
    for (const u of [ids.alice, ids.bob, ids.carol]) for (const p of ["candidate:view", "candidate:create", "candidate:update"]) await grant(u, p, "created");
    for (const u of [ids.alice, ids.carol]) await grant(u, "candidate:view_identity", "created");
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
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@intake.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  it("offers to fill only what is empty, compares the names, and writes nothing", async () => {
    const cand = await newCand("alice");
    const before = j(await app.inject({ url: `/api/v1/candidates/${cand}`, headers: h("alice") }));
    const r = await read("alice", cand, zone());
    expect(r.statusCode, r.body).toBe(200);
    expect(j(r)).toMatchObject({ readable: true, ok: true });
    expect(byField(r, "dateOfBirth")).toMatchObject({ read: "2001-02-03", current: null, status: "fills_empty", fillable: true });
    expect(byField(r, "nationality")).toMatchObject({ read: "AL", status: "fills_empty", fillable: true });
    expect(byField(r, "passportExpiry")).toMatchObject({ read: "2031-09-15", status: "fills_empty", fillable: true });
    expect(byField(r, "sex")).toMatchObject({ read: "female", status: "fills_empty", fillable: true });
    expect(byField(r, "familyName")).toMatchObject({ status: "same", fillable: false });
    expect(byField(r, "givenNames")).toMatchObject({ status: "same", fillable: false });
    expect(byField(r, "passportNumber")).toMatchObject({ status: "fills_empty", fillable: false });
    const after = j(await app.inject({ url: `/api/v1/candidates/${cand}`, headers: h("alice") }));
    expect(after.version).toBe(before.version);       // nothing was written
    expect(after.dateOfBirth ?? null).toBeNull();
  });

  it("after a person applies the offered fields, everything reads as the same", async () => {
    const cand = await newCand("alice");
    const v = j(await app.inject({ url: `/api/v1/candidates/${cand}`, headers: h("alice") })).version;
    const p = await patch("alice", `/api/v1/candidates/${cand}`, { version: v, dateOfBirth: "2001-02-03", nationality: "AL", passportExpiry: "2031-09-15", sex: "female" });
    expect(p.statusCode, p.body).toBe(200);
    const r = await read("alice", cand, zone());
    for (const f of ["dateOfBirth", "nationality", "passportExpiry", "sex"]) expect(byField(r, f), f).toMatchObject({ status: "same", fillable: false });
  });

  it("a value somebody already entered is a conflict and is never offered for replacement", async () => {
    const cand = await newCand("alice");
    const v = j(await app.inject({ url: `/api/v1/candidates/${cand}`, headers: h("alice") })).version;
    await patch("alice", `/api/v1/candidates/${cand}`, { version: v, dateOfBirth: "1999-09-09", sex: "male" });
    const r = await read("alice", cand, zone());
    expect(byField(r, "dateOfBirth")).toMatchObject({ read: "2001-02-03", current: "1999-09-09", status: "conflict", fillable: false });
    expect(byField(r, "sex")).toMatchObject({ read: "female", current: "male", status: "conflict", fillable: false });
    const other = await newCand("alice", "Arben", "Hoxha");
    expect(byField(await read("alice", other, zone()), "familyName")).toMatchObject({ read: "TESTI", current: "Hoxha", status: "conflict", fillable: false });
  });

  it("a field whose check digit fails is never offered, and the other fields are judged on their own digits", async () => {
    const cand = await newCand("alice");
    const z = zone().split("\n");
    // change one digit of the expiry date without changing its check digit
    const tampered = z[0] + "\n" + z[1]!.slice(0, 21) + "310916" + z[1]!.slice(27);
    const r = await read("alice", cand, tampered);
    expect(j(r).ok).toBe(false);
    expect(byField(r, "passportExpiry")).toMatchObject({ status: "needs_check", fillable: false });
    expect(byField(r, "dateOfBirth")).toMatchObject({ status: "fills_empty", fillable: true });
    expect(j(r).problems).toContain("mrz.check_failed");
  });

  it("compares the passport number with the stored one by its keyed hash, for people who may see identity", async () => {
    const cand = await newCand("alice");
    await post("alice", `/api/v1/candidates/${cand}/passports`, { number: "BA1234567", issuingCountry: "AL", expiryDate: "2031-09-15" });
    expect(byField(await read("alice", cand, zone()), "passportNumber")).toMatchObject({ status: "same", current: "stored" });
    expect(byField(await read("alice", cand, zone({ number: "BA7654321" })), "passportNumber")).toMatchObject({ status: "conflict" });
    expect(byField(await read("alice", cand, zone()), "passportCountry")).toMatchObject({ read: "AL", current: "AL", status: "same" });
  });

  it("a person without identity access gets no passport-number comparison at all (it would let a guess be tested)", async () => {
    const cand = await newCand("bob");
    const r = await read("bob", cand, zone());
    expect(r.statusCode).toBe(200);
    const fields = (j(r).suggestions as Array<{ field: string }>).map((s) => s.field);
    expect(fields).not.toContain("passportNumber");
    expect(fields).not.toContain("passportCountry");
    expect(fields).toContain("dateOfBirth");
  });

  it("staff cannot read another person's file, and a viewer who may not change it is refused", async () => {
    const cand = await newCand("alice");
    expect(j(await read("carol", cand, zone())).error.code).toBe("not_found");
    const r = await read("viewer", cand, zone());
    expect(r.statusCode).toBe(403);
    const anon = await app.inject({ method: "POST", url: `/api/v1/candidates/${cand}/intake/passport-mrz`, payload: { mrz: zone() } });
    expect(anon.statusCode).toBe(401);
  });

  it("text that is not a passport zone is reported as unreadable, with a reason a screen can translate", async () => {
    const cand = await newCand("alice");
    const r = await read("alice", cand, "x".repeat(100));
    expect(j(r)).toMatchObject({ readable: false, problems: ["mrz.not_two_lines"], suggestions: [] });
  });

  it("the audit trail records which fields were read, never the values", async () => {
    const cand = await newCand("alice");
    await read("alice", cand, zone({ number: "ZZ9998887", surname: "UNIQUEFAMILYNAME" }));
    const rows = (await admin.query("SELECT detail::text AS d FROM audit_events WHERE action='candidate.intake_passport_read' AND subject_id=$1", [cand])).rows;
    expect(rows.length).toBe(1);
    expect(rows[0].d).toContain("passport_mrz");
    expect(rows[0].d).not.toContain("ZZ9998887");
    expect(rows[0].d).not.toContain("UNIQUEFAMILYNAME");
    expect(rows[0].d).not.toContain("2001-02-03");
  });
});
