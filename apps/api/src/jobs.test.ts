import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Jobs + applications on a real PostgreSQL, through the HTTP API, as the non-owner app role (RLS applies).
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_jobs";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: jobs and applications", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  const ids = { alice: randomUUID(), bob: randomUUID(), drafter: randomUUID(), none: randomUUID() };
  const tokens: Record<keyof typeof ids, string> = { alice: "", bob: "", drafter: "", none: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: keyof typeof ids, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: keyof typeof ids, url: string, body: object, key: string = randomUUID()) =>
    app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": key }), payload: body });
  const get = (who: keyof typeof ids, url: string) => app.inject({ url, headers: h(who) });
  const patch = (who: keyof typeof ids, url: string, payload: object) => app.inject({ method: "PATCH", url, headers: h(who), payload });
  const newEmployer = async (who: keyof typeof ids) =>
    j(await post(who, "/api/v1/employers", { legalEntityId: E1, name: `Acme ${randomUUID().slice(0, 6)}`, country: "DE" })).id as string;
  const newCandidate = async (who: keyof typeof ids) =>
    j(await post(who, "/api/v1/candidates", { legalEntityId: E1, givenNames: "Arben", familyName: `Hoxha ${randomUUID().slice(0, 4)}` })).id as string;
  const newJob = async (who: keyof typeof ids, employerId: string, over: object = {}) => {
    const r = await post(who, "/api/v1/jobs", { employerId, title: "Welder", country: "de", publicationStatus: "published", ...over });
    expect(r.statusCode).toBe(201);
    return j(r);
  };
  const apply = (who: keyof typeof ids, candidateId: string, jobId: string, over: object = {}, key?: string) =>
    post(who, "/api/v1/applications", { candidateId, jobId, ...over }, key);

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
      await admin.query("INSERT INTO users (id, email, display_name) VALUES ($1,$2,$3)", [id, `${k}@emp.test`, k]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    // alice & bob: manage what they created, including submitting. drafter: sees every candidate/employer/job and may
    // prepare applications, but may not submit them. none: only views candidates it created (nothing here).
    const full = ["candidate:view", "candidate:create", "candidate:update", "employer:view", "employer:create", "employer:update",
      "job:view", "job:create", "job:update", "application:view", "application:create", "application:update", "application:submit"];
    for (const u of [ids.alice, ids.bob]) {
      for (const p of full) await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'created')", [u, p]);
    }
    for (const p of ["candidate:view", "employer:view", "job:view"]) {
      await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [ids.drafter, p]);
    }
    for (const p of ["application:view", "application:create", "application:update"]) {
      await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'created')", [ids.drafter, p]);
    }
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'candidate:view','created')", [ids.none]);

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Array<keyof typeof ids>) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@emp.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  it("requires authentication", async () => {
    expect((await app.inject({ url: "/api/v1/jobs" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/v1/applications" })).statusCode).toBe(401);
  });

  it("creates a job for a visible employer: entity taken from the employer, publication stamped, audited", async () => {
    const emp = await newEmployer("alice");
    const job = await newJob("alice", emp, { title: "  CNC operator ", salaryMin: 1800, salaryMax: 2400, currency: "eur", positions: 4, deadline: "2099-01-31" });
    expect(job).toMatchObject({ employerId: emp, legalEntityId: E1, title: "CNC operator", country: "DE", currency: "EUR", salaryMin: 1800,
      salaryMax: 2400, positions: 4, deadline: "2099-01-31", publicationStatus: "published", creatorUserId: ids.alice, version: 1 });
    expect(job.publishedAt).not.toBeNull();
    const a = await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE action='job.created' AND subject_id=$1", [job.id]);
    expect(a.rows[0].n).toBe(1);
    const draft = await newJob("alice", emp, { publicationStatus: "draft" });
    expect(draft.publishedAt).toBeNull();
  });

  it("validates salary and refuses a job for an employer the caller cannot see (404)", async () => {
    const emp = await newEmployer("alice");
    expect((await post("alice", "/api/v1/jobs", { employerId: emp, title: "X job", country: "DE", salaryMin: 3000, salaryMax: 2000, currency: "EUR" })).statusCode).toBe(422);
    expect((await post("alice", "/api/v1/jobs", { employerId: emp, title: "X job", country: "DE", salaryMin: 3000 })).statusCode).toBe(422); // no currency
    expect((await post("bob", "/api/v1/jobs", { employerId: emp, title: "Hidden", country: "DE" })).statusCode).toBe(404);
  });

  it("lists jobs with employer name, filters and keyset pagination; other staff see none of them", async () => {
    const emp = await newEmployer("alice");
    for (let i = 0; i < 3; i++) await newJob("alice", emp, { title: `Picker ${i}` });
    await newJob("alice", emp, { title: "Paused cook", publicationStatus: "draft" });
    const first = j(await get("alice", `/api/v1/jobs?employerId=${emp}&limit=2`));
    expect(first.total).toBe(4);
    expect(first.items[0].employerName).toMatch(/^Acme/);
    const second = j(await get("alice", `/api/v1/jobs?employerId=${emp}&limit=2&cursor=${first.nextCursor}`));
    expect(new Set([...first.items, ...second.items].map((x: any) => x.id)).size).toBe(4);
    expect(j(await get("alice", `/api/v1/jobs?employerId=${emp}&status=draft`)).total).toBe(1);
    expect(j(await get("alice", `/api/v1/jobs?employerId=${emp}&q=pick`)).total).toBe(3);
    expect(j(await get("bob", `/api/v1/jobs?employerId=${emp}`)).total).toBe(0);
    expect((await get("bob", `/api/v1/jobs/${first.items[0].id}`)).statusCode).toBe(404);
  });

  it("updates a job with optimistic locking and archives it (kept, hidden from lists)", async () => {
    const emp = await newEmployer("alice");
    const job = await newJob("alice", emp, { publicationStatus: "draft" });
    const up = await patch("alice", `/api/v1/jobs/${job.id}`, { version: 1, publicationStatus: "published", positions: 2 });
    expect(up.statusCode).toBe(200);
    expect(j(up)).toMatchObject({ publicationStatus: "published", positions: 2, version: 2 });
    expect(j(up).publishedAt).not.toBeNull();
    const stale = await patch("alice", `/api/v1/jobs/${job.id}`, { version: 1, title: "Late" });
    expect(stale.statusCode).toBe(409);
    expect(j(stale).error).toMatchObject({ code: "conflict.version", currentVersion: 2 });
    expect((await patch("bob", `/api/v1/jobs/${job.id}`, { version: 2, title: "Nope" })).statusCode).toBe(404);
    expect((await patch("alice", `/api/v1/jobs/${job.id}`, { version: 2, archived: true })).statusCode).toBe(200);
    expect(j(await get("alice", `/api/v1/jobs?employerId=${emp}`)).total).toBe(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM jobs WHERE id=$1", [job.id])).rows[0].n).toBe(1);
  });

  it("applies a candidate to a job as a draft; a second application for the same job is refused", async () => {
    const emp = await newEmployer("alice");
    const job = await newJob("alice", emp);
    const cand = await newCandidate("alice");
    const r = await apply("alice", cand, job.id, { notes: "Strong welder" });
    expect(r.statusCode).toBe(201);
    expect(j(r)).toMatchObject({ candidateId: cand, jobId: job.id, employerId: emp, status: "draft", employerResponse: "none", submittedAt: null, jobTitle: "Welder" });
    expect(j(r).candidate.givenNames).toBe("Arben");
    const dup = await apply("alice", cand, job.id);
    expect(dup.statusCode).toBe(409);
    expect(j(dup).error.code).toBe("conflict.duplicate");
  });

  it("is idempotent on create: a double click makes one application", async () => {
    const emp = await newEmployer("alice");
    const job = await newJob("alice", emp);
    const cand = await newCandidate("alice");
    const key = randomUUID();
    await Promise.all([apply("alice", cand, job.id, {}, key), apply("alice", cand, job.id, {}, key)]);
    const again = await apply("alice", cand, job.id, {}, key);
    expect(again.statusCode).toBe(201);
    expect(again.headers["idempotency-replayed"]).toBe("true");
    expect((await admin.query("SELECT count(*)::int AS n FROM employer_applications WHERE candidate_id=$1", [cand])).rows[0].n).toBe(1);
  });

  it("submits: time and person are stamped by the database, the employer response starts 'awaiting'; then accept/reject rules", async () => {
    const emp = await newEmployer("alice");
    const job = await newJob("alice", emp);
    const cand = await newCandidate("alice");
    const a = j(await apply("alice", cand, job.id));
    const s = await patch("alice", `/api/v1/applications/${a.id}`, { version: 1, status: "submitted" });
    expect(s.statusCode).toBe(200);
    expect(j(s)).toMatchObject({ status: "submitted", employerResponse: "awaiting", submittedBy: ids.alice, version: 2 });
    expect(j(s).submittedAt).not.toBeNull();
    const audited = await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE action='application.submitted' AND subject_id=$1", [a.id]);
    expect(audited.rows[0].n).toBe(1);
    expect((await patch("alice", `/api/v1/applications/${a.id}`, { version: 2, employerResponse: "rejected" })).statusCode).toBe(422); // reason required
    const rej = await patch("alice", `/api/v1/applications/${a.id}`, { version: 2, employerResponse: "rejected", decisionReason: "Needs EU licence" });
    expect(j(rej)).toMatchObject({ employerResponse: "rejected", decisionReason: "Needs EU licence" });
    // no going back to draft, no re-submitting
    expect((await patch("alice", `/api/v1/applications/${a.id}`, { version: 3, status: "cancelled" })).statusCode).toBe(409);
    const w = await patch("alice", `/api/v1/applications/${a.id}`, { version: 3, status: "withdrawn" });
    expect(j(w).status).toBe("withdrawn");
    const again = await patch("alice", `/api/v1/applications/${a.id}`, { version: 4, status: "submitted" });
    expect(again.statusCode).toBe(409);
    expect(j(again).error.code).toBe("rule.invalid_transition");
  });

  it("the employer's answer cannot be recorded on a draft", async () => {
    const emp = await newEmployer("alice");
    const job = await newJob("alice", emp);
    const a = j(await apply("alice", await newCandidate("alice"), job.id));
    const r = await patch("alice", `/api/v1/applications/${a.id}`, { version: 1, employerResponse: "accepted" });
    expect(r.statusCode).toBe(409);
    expect(j(r).error.code).toBe("rule.not_submitted");
  });

  it("a job that is not published or past its deadline cannot receive a submission; a filled job takes no new candidates", async () => {
    const emp = await newEmployer("alice");
    const draftJob = await newJob("alice", emp, { publicationStatus: "draft" });
    const a = j(await apply("alice", await newCandidate("alice"), draftJob.id));
    const r = await patch("alice", `/api/v1/applications/${a.id}`, { version: 1, status: "submitted" });
    expect(r.statusCode).toBe(409);
    expect(j(r).error.code).toBe("rule.job_not_open");
    const late = await newJob("alice", emp);
    const b = j(await apply("alice", await newCandidate("alice"), late.id));
    await admin.query("UPDATE jobs SET deadline = current_date - 1 WHERE id=$1", [late.id]);
    expect(j(await patch("alice", `/api/v1/applications/${b.id}`, { version: 1, status: "submitted" })).error.code).toBe("rule.job_not_open");
    const filled = await newJob("alice", emp);
    await patch("alice", `/api/v1/jobs/${filled.id}`, { version: 1, publicationStatus: "filled" });
    const c = await apply("alice", await newCandidate("alice"), filled.id);
    expect(c.statusCode).toBe(409);
    expect(j(c).error.code).toBe("rule.job_closed");
  });

  it("preparing is not submitting: a user without application:submit cannot submit, even with update rights", async () => {
    const emp = await newEmployer("alice");
    const job = await newJob("alice", emp);
    const cand = await newCandidate("alice");
    const a = await apply("drafter", cand, job.id);
    expect(a.statusCode).toBe(201);
    const r = await patch("drafter", `/api/v1/applications/${j(a).id}`, { version: 1, status: "submitted" });
    expect(r.statusCode).toBe(403);
    expect((await admin.query("SELECT status FROM employer_applications WHERE id=$1", [j(a).id])).rows[0].status).toBe("draft");
  });

  it("keeps one primary application per candidate (setting a new one moves the flag)", async () => {
    const emp = await newEmployer("alice");
    const [j1, j2] = [await newJob("alice", emp), await newJob("alice", emp)];
    const cand = await newCandidate("alice");
    const a1 = j(await apply("alice", cand, j1.id, { isPrimary: true }));
    const a2 = j(await apply("alice", cand, j2.id));
    expect(j(await patch("alice", `/api/v1/applications/${a2.id}`, { version: 1, isPrimary: true })).isPrimary).toBe(true);
    const list = j(await get("alice", `/api/v1/applications?candidateId=${cand}`));
    expect(list.total).toBe(2);
    expect(list.items.find((x: any) => x.id === a1.id).isPrimary).toBe(false);
  });

  it("STAFF ISOLATION: Bob cannot see, list, apply to or change Alice's jobs and applications", async () => {
    const emp = await newEmployer("alice");
    const job = await newJob("alice", emp);
    const cand = await newCandidate("alice");
    const a = j(await apply("alice", cand, job.id));
    expect(j(await get("bob", `/api/v1/applications?jobId=${job.id}`)).total).toBe(0);
    expect(j(await get("bob", "/api/v1/applications")).items.some((x: any) => x.id === a.id)).toBe(false);
    expect((await patch("bob", `/api/v1/applications/${a.id}`, { version: 1, status: "submitted" })).statusCode).toBe(404);
    expect((await apply("bob", cand, job.id)).statusCode).toBe(404); // candidate hidden
    const bobCand = await newCandidate("bob");
    expect((await apply("bob", bobCand, job.id)).statusCode).toBe(404); // job hidden
    expect((await apply("none", cand, job.id)).statusCode).toBe(404);
  });

  it("the app role cannot delete, forge submission fields or re-point an application", async () => {
    const emp = await newEmployer("alice");
    const job = await newJob("alice", emp);
    const a = j(await apply("alice", await newCandidate("alice"), job.id));
    const c = await appPool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.actor_id', $1, true)", [ids.alice]);
      await expect(c.query("DELETE FROM employer_applications WHERE id=$1", [a.id])).rejects.toMatchObject({ code: "42501" });
      await c.query("ROLLBACK"); await c.query("BEGIN");
      await c.query("SELECT set_config('app.actor_id', $1, true)", [ids.alice]);
      await expect(c.query("UPDATE employer_applications SET submitted_at=now() WHERE id=$1", [a.id])).rejects.toMatchObject({ code: "42501" });
      await c.query("ROLLBACK"); await c.query("BEGIN");
      await c.query("SELECT set_config('app.actor_id', $1, true)", [ids.alice]);
      await expect(c.query("UPDATE employer_applications SET job_id=job_id WHERE id=$1", [a.id])).rejects.toMatchObject({ code: "42501" });
      await c.query("ROLLBACK"); await c.query("BEGIN");
      await c.query("SELECT set_config('app.actor_id', $1, true)", [ids.alice]);
      await expect(c.query("DELETE FROM jobs WHERE id=$1", [job.id])).rejects.toMatchObject({ code: "42501" });
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });

  it("PUBLIC: lists only open jobs, without the employer or staff data, and the salary only when made public", async () => {
    const tag = `Zq${randomUUID().slice(0, 6)}`;
    const emp = await newEmployer("alice");
    const open = await newJob("alice", emp, { title: `${tag} welder`, city: "Munich", salaryMin: 2000, salaryMax: 2500, currency: "EUR" });
    const paid = await newJob("alice", emp, { title: `${tag} cook`, salaryMin: 1800, salaryMax: 1800, currency: "EUR", salaryPublic: true, country: "AT" });
    await newJob("alice", emp, { title: `${tag} draft`, publicationStatus: "draft" });
    await newJob("alice", emp, { title: `${tag} late`, deadline: "2020-01-01" });
    const paused = await newJob("alice", emp, { title: `${tag} paused` });
    expect((await patch("alice", `/api/v1/jobs/${paused.id}`, { version: paused.version, publicationStatus: "paused" })).statusCode).toBe(200);

    const r = await app.inject({ url: `/api/v1/public/jobs?q=${tag}` }); // anonymous visitor
    expect(r.statusCode).toBe(200);
    const body = j(r);
    expect(body.total).toBe(2);
    expect(body.items.map((x: any) => x.id).sort()).toEqual([open.id, paid.id].sort());
    const w = body.items.find((x: any) => x.id === open.id);
    expect(w).toMatchObject({ title: `${tag} welder`, city: "Munich", country: "DE", salaryMin: null, salaryMax: null, currency: null });
    for (const k of ["employerId", "employerName", "legalEntityId", "creatorUserId", "departmentId", "publicationStatus", "version"]) expect(w).not.toHaveProperty(k);
    expect(body.items.find((x: any) => x.id === paid.id)).toMatchObject({ salaryMin: 1800, currency: "EUR" });
    expect(j(await app.inject({ url: `/api/v1/public/jobs?q=${tag}&country=at` })).items.map((x: any) => x.id)).toEqual([paid.id]);
    expect(j(await app.inject({ url: "/api/v1/public/jobs?q=%25" })).total).toBe(0); // wildcards are literal

    expect((await app.inject({ url: `/api/v1/public/jobs/${open.id}` })).statusCode).toBe(200);
    expect((await app.inject({ url: `/api/v1/public/jobs/${paused.id}` })).statusCode).toBe(404);
    const countries = j(await app.inject({ url: "/api/v1/public/jobs/countries" })).items.map((x: any) => x.country);
    expect(countries).toEqual(expect.arrayContaining(["AT", "DE"]));
    // archiving the employer takes its jobs off the website
    const e = j(await get("alice", `/api/v1/employers/${emp}`));
    expect((await patch("alice", `/api/v1/employers/${emp}`, { version: e.version, archived: true })).statusCode).toBe(200);
    expect(j(await app.inject({ url: `/api/v1/public/jobs?q=${tag}` })).total).toBe(0);
  });
});
