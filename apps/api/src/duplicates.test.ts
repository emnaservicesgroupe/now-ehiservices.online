import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Duplicate engine (BR-02) on a real PostgreSQL, through the HTTP API, as the app role (RLS applies).
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_dups";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: duplicate engine", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // alice: manages her candidates, may read full passport numbers and verify passports. bob: manages his own,
  // masked numbers only. viewer: sees every candidate, changes nothing.
  const ids = { alice: randomUUID(), bob: randomUUID(), viewer: randomUUID(), reviewer: randomUUID(), merger: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { alice: "", bob: "", viewer: "", reviewer: "", merger: "" };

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
    await grant(ids.reviewer, "duplicate:review", "all");
    await grant(ids.merger, "duplicate:review", "all");
    await grant(ids.merger, "duplicate:merge", "all");

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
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


  const dups = async (who: Who, c: string) => j(await get(who, `/api/v1/candidates/${c}/duplicates`));
  const queue = async (state = "open") => j(await get("reviewer", `/api/v1/duplicate-reviews?state=${state}`));
  const pairOf = async (x: string, y: string, state = "open") =>
    (await queue(state)).items.find((r: any) => [r.a.id, r.b.id].sort().join() === [x, y].sort().join());
  const cand = async (who: Who, givenNames: string, familyName: string, dateOfBirth?: string) =>
    j(await post(who, "/api/v1/candidates", { legalEntityId: E1, givenNames, familyName, ...(dateOfBirth ? { dateOfBirth } : {}) })).id as string;

  it("finds the same full name + date of birth (case and spaces ignored), never the name alone", async () => {
    const tag = randomUUID().slice(0, 6);
    const a = await cand("alice", `Arben ${tag}`, "Hoxha", "1991-02-03");
    const b = await cand("alice", ` arben  ${tag.toUpperCase()}`, "HOXHA", "1991-02-03");
    const nameOnly = await cand("alice", `Arben ${tag}`, "Hoxha");
    const d = await dups("alice", a);
    expect(d.possibleElsewhere).toBe(false);
    expect(d.matches).toEqual([expect.objectContaining({ candidateId: b, signals: ["name_dob"] })]);
    expect((await dups("alice", nameOnly)).matches).toEqual([]);
    expect(await pairOf(a, b)).toMatchObject({ signals: ["name_dob"], state: "open" });
  });

  it("matches personal phones and passports across staff; an agency's shared contact is never a signal", async () => {
    const mine = await cand("alice", "Besa", `K ${randomUUID().slice(0, 4)}`);
    const theirs = await cand("bob", "Drita", `L ${randomUUID().slice(0, 4)}`);
    const agencyA = await cand("alice", "Erion", `M ${randomUUID().slice(0, 4)}`);
    const agencyB = await cand("bob", "Fatos", `N ${randomUUID().slice(0, 4)}`);
    const phone = `+3556${Math.floor(Math.random() * 1e8).toString().padStart(8, "0")}`;
    expect((await post("alice", `/api/v1/candidates/${mine}/contacts`, { kind: "phone", value: phone })).statusCode).toBe(201);
    expect((await post("bob", `/api/v1/candidates/${theirs}/contacts`, { kind: "phone", value: phone })).statusCode).toBe(201);
    const office = `+3554${Math.floor(Math.random() * 1e8).toString().padStart(8, "0")}`;
    await post("alice", `/api/v1/candidates/${agencyA}/contacts`, { kind: "phone", value: office, scope: "agency_official" });
    await post("bob", `/api/v1/candidates/${agencyB}/contacts`, { kind: "phone", value: office, scope: "agency_official" });

    // staff: only the fixed answer about the other's candidate — no id, name, owner, signals or count
    const ad = await dups("alice", mine);
    expect(ad).toEqual({ matches: [], possibleElsewhere: true });
    const bd = await get("bob", `/api/v1/candidates/${theirs}/duplicates`);
    expect(j(bd)).toEqual({ matches: [], possibleElsewhere: true });
    expect(bd.body).not.toContain(mine);
    expect((await get("bob", `/api/v1/candidates/${mine}/duplicates`)).statusCode).toBe(404);
    // the viewer (sees everything) gets the full picture
    expect((await dups("viewer", mine)).matches).toEqual([expect.objectContaining({ candidateId: theirs, signals: ["phone"] })]);
    // shared agency line: no pair at all
    expect((await dups("viewer", agencyA)).matches).toEqual([]);
    expect(await pairOf(agencyA, agencyB)).toBeUndefined();

    // a passport adds a second signal to the same single pair
    const number = `P${Math.floor(Math.random() * 1e9).toString().padStart(9, "0")}`;
    expect((await post("alice", `/api/v1/candidates/${mine}/passports`, { number, issuingCountry: "AL", expiryDate: "2031-01-01", isCurrent: false })).statusCode).toBe(201);
    expect((await post("bob", `/api/v1/candidates/${theirs}/passports`, { number, issuingCountry: "AL", expiryDate: "2031-01-01", isCurrent: false })).statusCode).toBe(201);
    const pair = await pairOf(mine, theirs);
    expect(pair.signals).toEqual(["passport", "phone"]);
    expect([pair.a.createdBy, pair.b.createdBy].sort()).toEqual(["alice", "bob"]);
    const n = (await admin.query("SELECT count(*)::int AS n FROM duplicate_reviews WHERE $1 IN (candidate_a, candidate_b)", [mine])).rows[0].n;
    expect(n).toBe(1);
  });

  it("only reviewers see the queue; a decision is versioned, audited, and 'not the same person' reopens only on a new kind of signal", async () => {
    expect((await get("alice", "/api/v1/duplicate-reviews")).statusCode).toBe(403);
    expect((await app.inject({ url: "/api/v1/duplicate-reviews" })).statusCode).toBe(401);
    const tag = randomUUID().slice(0, 6);
    const a = await cand("alice", `Gent ${tag}`, "Prifti", "1985-05-05");
    const b = await cand("alice", `Gent ${tag}`, "Prifti", "1985-05-05");
    const pair = await pairOf(a, b);
    expect((await patch("alice", `/api/v1/duplicate-reviews/${pair.id}`, { version: pair.version, state: "not_duplicate" })).statusCode).toBe(403);
    const dec = await patch("reviewer", `/api/v1/duplicate-reviews/${pair.id}`, { version: pair.version, state: "not_duplicate", note: "twins" });
    expect(dec.statusCode).toBe(200);
    expect(j(dec)).toMatchObject({ state: "not_duplicate", decidedBy: "reviewer", note: "twins" });
    expect((await patch("reviewer", `/api/v1/duplicate-reviews/${pair.id}`, { version: pair.version, state: "open" })).statusCode).toBe(409);
    // dismissed: staff no longer see it
    expect((await dups("alice", a)).matches).toEqual([]);
    // the same signal again (renaming back and forth) does not reopen it
    await patch("alice", `/api/v1/candidates/${b}`, { version: 1, familyName: "Prifti " });
    expect((await pairOf(a, b, "not_duplicate"))?.id).toBe(pair.id);
    // a new kind of signal does
    const email = `g.${tag}@example.com`;
    await post("alice", `/api/v1/candidates/${a}/contacts`, { kind: "email", value: email });
    await post("alice", `/api/v1/candidates/${b}/contacts`, { kind: "email", value: email });
    const again = await pairOf(a, b);
    expect(again).toMatchObject({ id: pair.id, state: "open", signals: ["email", "name_dob"], decidedBy: null });
    const au = await admin.query("SELECT action FROM audit_events WHERE subject_type='duplicate_review' AND subject_id=$1", [pair.id]);
    expect(au.rows.map((r) => r.action)).toEqual(["duplicate.not_duplicate"]);
  });

  it("a pair decided 'not the same person' no longer warns staff on the contact either", async () => {
    const mine = await cand("alice", "Hana", `R ${randomUUID().slice(0, 4)}`);
    const theirs = await cand("bob", "Ilir", `S ${randomUUID().slice(0, 4)}`);
    const phone = `+3556${Math.floor(Math.random() * 1e8).toString().padStart(8, "0")}`;
    await post("alice", `/api/v1/candidates/${mine}/contacts`, { kind: "phone", value: phone });
    const bc = j(await post("bob", `/api/v1/candidates/${theirs}/contacts`, { kind: "phone", value: phone }));
    expect(bc.possibleDuplicateElsewhere).toBe(true);
    const pair = await pairOf(mine, theirs);
    expect((await patch("reviewer", `/api/v1/duplicate-reviews/${pair.id}`, { version: pair.version, state: "not_duplicate" })).statusCode).toBe(200);
    const d = j(await get("bob", `/api/v1/candidates/${theirs}/details`));
    expect(d.contacts[0].possibleDuplicateElsewhere).toBe(false);
    expect(await dups("bob", theirs)).toEqual({ matches: [], possibleElsewhere: false });
  });

  it("the app role cannot write reviews directly or change who decided", async () => {
    const c = await appPool.connect();
    try {
      await expect(c.query("INSERT INTO duplicate_reviews (candidate_a, candidate_b, signals) VALUES (gen_random_uuid(), gen_random_uuid(), '{phone}')"))
        .rejects.toMatchObject({ code: "42501" });
      await expect(c.query("UPDATE duplicate_reviews SET signals='{phone}'")).rejects.toMatchObject({ code: "42501" });
      await expect(c.query("DELETE FROM duplicate_reviews")).rejects.toMatchObject({ code: "42501" });
    } finally { c.release(); }
  });

  describe("reversible merge", () => {
    const mergeUrl = (r: string) => `/api/v1/duplicate-reviews/${r}/merge`;
    const samePair = async () => {
      const tag = randomUUID().slice(0, 6);
      const a = await cand("alice", `Klea ${tag}`, "Dervishi", "1990-07-07");
      const b = await cand("bob", `Klea ${tag}`, "Dervishi", "1990-07-07");
      const p = await pairOf(a, b);
      const d = await patch("reviewer", `/api/v1/duplicate-reviews/${p.id}`, { version: p.version, state: "same_person" });
      expect(d.statusCode).toBe(200);
      return { a, b, review: j(d) };
    };

    it("needs duplicate:merge and a pair marked same person", async () => {
      const tag = randomUUID().slice(0, 6);
      const a = await cand("alice", `Lule ${tag}`, "Gjoka", "1992-01-01");
      const b = await cand("alice", `Lule ${tag}`, "Gjoka", "1992-01-01");
      const open = await pairOf(a, b);
      const r1 = await post("merger", mergeUrl(open.id), { survivorId: a });
      expect(r1.statusCode).toBe(409);
      expect(j(r1).error.code).toBe("rule.merge_needs_same_person");
      const { a: x, review } = await samePair();
      expect((await post("reviewer", mergeUrl(review.id), { survivorId: x })).statusCode).toBe(403);
      expect((await post("alice", mergeUrl(review.id), { survivorId: x })).statusCode).toBe(403);
      expect((await post("merger", mergeUrl(review.id), { survivorId: randomUUID() })).statusCode).toBe(422);
      expect((await post("merger", mergeUrl(randomUUID()), { survivorId: x })).statusCode).toBe(404);
    });

    it("archives the other file with a pointer, moves nothing, and undo restores it", async () => {
      const { a, b, review } = await samePair();
      const phone = `+3556${Math.floor(Math.random() * 1e8).toString().padStart(8, "0")}`;
      expect((await post("bob", `/api/v1/candidates/${b}/contacts`, { kind: "phone", value: phone })).statusCode).toBe(201);
      const key = randomUUID();
      const m = await post("merger", mergeUrl(review.id), { survivorId: a }, key);
      expect(m.statusCode).toBe(201);
      const merged = j(m);
      expect(merged.merge).toMatchObject({ survivorId: a, mergedId: b, mergedBy: "merger" });
      // same key replays; a fresh key is refused because the file is already merged away
      const again = await post("merger", mergeUrl(review.id), { survivorId: a }, key);
      expect(again.headers["idempotency-replayed"]).toBe("true");
      expect(j(await post("merger", mergeUrl(review.id), { survivorId: a })).error.code).toBe("rule.merge_archived");
      // the merged file: archived, points at the survivor, its contact untouched, gone from lists
      const cb = j(await get("bob", `/api/v1/candidates/${b}`));
      expect(cb).toMatchObject({ mergedInto: a });
      expect(cb.archivedAt).toBeTruthy();
      const contact = (await admin.query("SELECT candidate_id FROM candidate_contacts WHERE candidate_id=$1", [b])).rows;
      expect(contact).toHaveLength(1);
      const list = j(await get("bob", "/api/v1/candidates?limit=100"));
      expect(JSON.stringify(list)).not.toContain(b);
      // the decision cannot be changed while merged; a plain edit cannot restore the file
      const cur = await pairOf(a, b, "same_person");
      const ch = await patch("reviewer", `/api/v1/duplicate-reviews/${review.id}`, { version: cur.version, state: "not_duplicate" });
      expect(ch.statusCode).toBe(409);
      expect(j(ch).error.code).toBe("rule.merge_undo_first");
      const c = await appPool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT set_config('app.actor_id', $1, true)", [ids.alice]);
        await expect(c.query("UPDATE candidates SET merged_into = $2 WHERE id=$1", [a, b])).rejects.toMatchObject({ code: "42501" });
        await c.query("ROLLBACK");
      } finally { c.release(); }
      // undo
      expect((await post("reviewer", `/api/v1/candidate-merges/${merged.merge.id}/undo`, {})).statusCode).toBe(403);
      const u = await post("merger", `/api/v1/candidate-merges/${merged.merge.id}/undo`, {});
      expect(u.statusCode).toBe(200);
      expect(j(u).merge).toBeNull();
      const restored = j(await get("bob", `/api/v1/candidates/${b}`));
      expect(restored).toMatchObject({ mergedInto: null, archivedAt: null });
      const u2 = await post("merger", `/api/v1/candidate-merges/${merged.merge.id}/undo`, {});
      expect(j(u2).error.code).toBe("rule.merge_already_undone");
      const au = await admin.query("SELECT action FROM audit_events WHERE subject_type='duplicate_review' AND subject_id=$1 ORDER BY id", [review.id]);
      expect(au.rows.map((r) => r.action)).toEqual(["duplicate.same_person", "duplicate.merged", "duplicate.merge_undone"]);
      // history is kept
      const hist = (await admin.query("SELECT undone_at FROM candidate_merges WHERE review_id=$1", [review.id])).rows;
      expect(hist).toHaveLength(1);
      expect(hist[0].undone_at).toBeTruthy();
    });

    it("refuses while the file to merge away has applications in progress", async () => {
      const { a, b, review } = await samePair();
      const emp = randomUUID();
      await admin.query("BEGIN");
      await admin.query("SELECT set_config('app.actor_id', $1, true)", [ids.bob]);
      await admin.query("INSERT INTO employers (id, legal_entity_id, name, creator_user_id) VALUES ($1,$2,$3,$4)", [emp, E1, `Emp ${emp.slice(0, 6)}`, ids.bob]);
      await admin.query("INSERT INTO employer_applications (legal_entity_id, candidate_id, employer_id, position, submitted_by) VALUES ($1,$2,$3,'Welder',$4)", [E1, b, emp, ids.bob]);
      await admin.query("COMMIT");
      const r = await post("merger", mergeUrl(review.id), { survivorId: a });
      expect(r.statusCode).toBe(409);
      expect(j(r).error.code).toBe("rule.merge_open_applications");
      // merging the other way round keeps the file with the application
      expect((await post("merger", mergeUrl(review.id), { survivorId: b })).statusCode).toBe(201);
    });
  });
});
