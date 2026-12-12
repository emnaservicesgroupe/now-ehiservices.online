import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Job orders (staff) and the public job list (website), end to end against PostgreSQL.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_jobs";
const APP_LOGIN = "test-only-app-login";
const AUTH_LOGIN = "test-only-auth-login";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";
const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("jobs and public jobs", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;

  const E1 = randomUUID();
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), viewer: randomUUID() };
  const email = { owner: "owner@gb.test", alice: "alice@gb.test", bob: "bob@gb.test", viewer: "viewer@gb.test" };
  const tokens: Record<string, string> = {};

  const j = (r: { body: string }) => JSON.parse(r.body);
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
  const key = () => randomUUID();
  const post = (t: string, url: string, payload: object, idem: string | null = key()) =>
    app.inject({ method: "POST", url, headers: { ...bearer(t), ...(idem ? { "idempotency-key": idem } : {}) }, payload });
  const get = (t: string, url: string) => app.inject({ url, headers: bearer(t) });

  const newCandidate = async (t: string, given = "Ali") =>
    j(await post(t, "/api/v1/candidates", { legalEntityId: E1, givenNames: given, familyName: "Ben Salah", sex: "male" })).id as string;
  const newEmployer = async (t: string, name = `Employer ${randomUUID().slice(0, 8)}`) =>
    j(await post(t, "/api/v1/employers", { legalEntityId: E1, name, country: "Albania" })).id as string;
  const apply = (t: string, candidateId: string, employerId: string, position = "Welder") =>
    post(t, `/api/v1/candidates/${candidateId}/applications`, { employerId, position });
  const patch = (t: string, url: string, payload: object) => app.inject({ method: "PATCH", url, headers: bearer(t), payload });
  const anon = (url: string) => app.inject({ url });
  const newJob = async (t: string, employerId: string, extra: object = {}) => {
    const r = await post(t, "/api/v1/jobs", { employerId, title: "Forklift driver", country: "DE", positions: 3, salaryMin: 2400, salaryMax: 2800, currency: "EUR", ...extra });
    expect(r.statusCode).toBe(201);
    return j(r);
  };

  const review = (t: string, id: string, payload: object) => post(t, `/api/v1/jobs/${id}/review`, payload, null);
  // A job becomes live the proper way: written (alice) → sent for review (alice) → approved (bob) → published (alice).
  const liveJob = async (t: string, employerId: string, extra: object = {}) => {
    let job = await newJob(t, employerId, extra);
    job = j(await review(t, job.id, { version: job.version, action: "submit" }));
    job = j(await review(tokens["bob"]!, job.id, { version: job.version, action: "approve" }));
    const r = await patch(t, `/api/v1/jobs/${job.id}`, { version: job.version, publicationStatus: "published" });
    expect(r.statusCode).toBe(200);
    return j(r);
  };

  beforeAll(async () => {
    const root = new Client({ connectionString: adminUrl });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await root.query(`CREATE DATABASE ${DB}`);
    await root.end();
    admin = new Client({ connectionString: withDb(adminUrl!, DB) });
    await admin.connect();
    await migrate(admin);
    await admin.query(`ALTER ROLE gb_app LOGIN PASSWORD '${APP_LOGIN}'`);
    await admin.query(`ALTER ROLE gb_auth LOGIN PASSWORD '${AUTH_LOGIN}'`);
    await admin.query("INSERT INTO legal_entities (id, name) VALUES ($1, 'Test Entity')", [E1]);

    const hash = await hashPassword(PW);
    const mk = async (id: string, em: string, name: string, owner = false) => {
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, em, name, owner]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    };
    await mk(ids.owner, email.owner, "Owner", true);
    await mk(ids.alice, email.alice, "Alice");
    await mk(ids.bob, email.bob, "Bob");
    await mk(ids.viewer, email.viewer, "Viewer");
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'*:*','all')", [ids.owner]);
    const grant = (u: string, perms: string[], scope: string) =>
      Promise.all(perms.map((p) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,$3)", [u, p, scope])));
    for (const u of [ids.alice, ids.bob]) {
      await grant(u, ["candidate:view", "candidate:create", "candidate:update"], "created");
      await grant(u, ["employer:view", "employer:create", "employer:update", "application:view", "application:create", "application:update", "application:set_primary"], "all");
      await grant(u, ["job:view", "job:create", "job:update"], "all");
    }
    await grant(ids.bob, ["job:approve"], "all");
    // The viewer may see candidates created by Alice's team? No: keep it simple — shared via an explicit grant below.
    await grant(ids.viewer, ["employer:view", "application:view"], "all");

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", APP_LOGIN), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", AUTH_LOGIN), max: 4 });
    const keys = await generateKeyPair("EdDSA", { crv: "Ed25519" });
    app = await buildApp({
      appPool, authPool, jwt: keys, mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 7 * 86_400, refreshAbsoluteSec: 30 * 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const [name, em] of Object.entries(email)) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: em, password: PW } });
      expect(r.statusCode).toBe(200);
      tokens[name] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  it("creates a job for an employer; salary range and currency are validated; idempotent create", async () => {
    const t = tokens["alice"]!;
    const e = await newEmployer(t);
    const bad = await post(t, "/api/v1/jobs", { employerId: e, title: "Welder", country: "DE", salaryMin: 3000, salaryMax: 2000, currency: "EUR" });
    expect(bad.statusCode).toBe(422);
    const noCur = await post(t, "/api/v1/jobs", { employerId: e, title: "Welder", country: "DE", salaryMin: 3000 });
    expect(noCur.statusCode).toBe(422);
    const k = key();
    const a = await post(t, "/api/v1/jobs", { employerId: e, title: "Welder", country: "de" }, k);
    const b = await post(t, "/api/v1/jobs", { employerId: e, title: "Welder", country: "de" }, k);
    expect(a.statusCode).toBe(201);
    expect(j(b).id).toBe(j(a).id);
    expect(j(a)).toMatchObject({ country: "DE", publicationStatus: "draft", salaryPublic: false, employerName: expect.any(String), applicationCount: 0 });
    const list = j(await get(t, `/api/v1/jobs?employerId=${e}`));
    expect(list.total).toBe(1);
  });

  it("publishing stamps published_at once; optimistic locking; archive hides from the list", async () => {
    const t = tokens["alice"]!;
    const job = await liveJob(t, await newEmployer(t));
    const p1 = job;
    expect(p1.publishedAt).toBeTruthy();
    const stale = await patch(t, `/api/v1/jobs/${job.id}`, { version: job.version - 1, positions: 9 });
    expect(stale.statusCode).toBe(409);
    expect(j(stale).error.currentVersion).toBe(p1.version);
    const p2 = j(await patch(t, `/api/v1/jobs/${job.id}`, { version: p1.version, publicationStatus: "paused" }));
    expect(p2.publishedAt).toBe(p1.publishedAt);
    await patch(t, `/api/v1/jobs/${job.id}`, { version: p2.version, archived: true });
    expect(j(await get(t, `/api/v1/jobs?q=Forklift&employerId=${job.employerId}`)).total).toBe(0);
    expect((await admin.query("SELECT archived_at FROM jobs WHERE id=$1", [job.id])).rows[0].archived_at).not.toBeNull();
  });

  it("a user without job:view sees no jobs, and gets 404 on a job by id", async () => {
    const job = await newJob(tokens["alice"]!, await newEmployer(tokens["alice"]!));
    expect((await get(tokens["viewer"]!, `/api/v1/jobs/${job.id}`)).statusCode).toBe(404);
    expect(j(await get(tokens["viewer"]!, "/api/v1/jobs")).total).toBe(0);
  });

  it("an application can answer an open job: position defaults to the job title; closed jobs and other employers are refused", async () => {
    const t = tokens["alice"]!;
    const e = await newEmployer(t);
    const job = await liveJob(t, e, { title: "Crane operator" });
    const c = await newCandidate(t);
    const r = await post(t, `/api/v1/candidates/${c}/applications`, { employerId: e, jobId: job.id });
    expect(r.statusCode).toBe(201);
    expect(j(r)).toMatchObject({ jobId: job.id, position: "Crane operator", status: "applied" });
    expect(j(await get(t, `/api/v1/jobs/${job.id}`)).applicationCount).toBe(1);

    const other = await newEmployer(t);
    expect((await post(t, `/api/v1/candidates/${c}/applications`, { employerId: other, jobId: job.id })).statusCode).toBe(404);

    const cur = j(await get(t, `/api/v1/jobs/${job.id}`));
    await patch(t, `/api/v1/jobs/${job.id}`, { version: cur.version, publicationStatus: "filled" });
    const c2 = await newCandidate(t, "Omar");
    const closed = await post(t, `/api/v1/candidates/${c2}/applications`, { employerId: e, jobId: job.id });
    expect(closed.statusCode).toBe(409);
    expect(j(closed).error.code).toBe("rule.job_closed");
  });

  it("PUBLIC: lists only open jobs; never the employer; salary only when opted in; closed jobs answer 404", async () => {
    const t = tokens["alice"]!;
    const name = `Secret Employer ${randomUUID().slice(0, 6)}`;
    const e = await newEmployer(t, name);
    const tag = randomUUID().slice(0, 8);
    const open = await liveJob(t, e, { title: `Picker ${tag}`, country: "RO" });
    await newJob(t, e, { title: `Picker ${tag} draft` });
    const past = await liveJob(t, e, { title: `Picker ${tag} past` });
    await admin.query("UPDATE jobs SET deadline = current_date - 1 WHERE id=$1", [past.id]);

    const list = await anon(`/api/v1/public/jobs?q=${tag}`);
    expect(list.statusCode).toBe(200);
    const body = j(list);
    expect(body.items.map((x: any) => x.id)).toEqual([open.id]);
    expect(list.body).not.toContain(name);
    expect(list.body).not.toContain(e);
    expect(body.items[0]).toMatchObject({ salaryMin: null, salaryMax: null, currency: null });
    expect(body.items[0]).not.toHaveProperty("employerId");

    expect((await patch(t, `/api/v1/jobs/${open.id}`, { version: open.version, salaryPublic: true })).statusCode).toBe(200);
    expect(j(await anon(`/api/v1/public/jobs/${open.id}`))).toMatchObject({ salaryMin: 2400, salaryMax: 2800, currency: "EUR" });
    expect(j(await anon("/api/v1/public/jobs/countries")).items).toContainEqual({ country: "RO", count: expect.any(Number) });

    // an inactive employer takes its jobs off the website
    const emp = (await admin.query("SELECT version FROM employers WHERE id=$1", [e])).rows[0];
    await patch(t, `/api/v1/employers/${e}`, { version: emp.version, status: "inactive" });
    expect((await anon(`/api/v1/public/jobs/${open.id}`)).statusCode).toBe(404);
    expect((await anon(`/api/v1/public/jobs/${past.id}`)).statusCode).toBe(404);
    expect((await anon("/api/v1/public/jobs/not-a-uuid")).statusCode).toBe(422);
  });

  it("PUBLIC: search input is treated literally (LIKE wildcards escaped)", async () => {
    const r = j(await anon("/api/v1/public/jobs?q=%25"));
    expect(r.items.every((x: any) => /%/.test(x.title + (x.titleAr ?? "") + (x.city ?? "")))).toBe(true);
  });

  // ---------------------------------------------------------------------------------------------- lifecycle (migration 0042)
  it("LIFECYCLE: nothing goes live without an approval from a second person; the owner may publish directly", async () => {
    const t = tokens["alice"]!;
    const e = await newEmployer(t);
    const job = await newJob(t, e);
    expect(job).toMatchObject({ approvalState: "draft", publicationStatus: "draft", approvedAt: null });

    // straight to published is refused, whatever the screen shows
    const early = await patch(t, `/api/v1/jobs/${job.id}`, { version: job.version, publicationStatus: "published" });
    expect(early.statusCode).toBe(409);
    expect(j(early).error.code).toBe("rule.job_not_approved");
    const asCreate = await post(t, "/api/v1/jobs", { employerId: e, title: "Direct", country: "DE", publicationStatus: "published" });
    expect(asCreate.statusCode).toBe(409);

    // approving a draft that was never sent for review is a skipped step
    const skip = await review(tokens["bob"]!, job.id, { version: job.version, action: "approve" });
    expect(skip.statusCode).toBe(409);
    expect(j(skip).error.code).toBe("rule.job_review_transition");

    const sent = j(await review(t, job.id, { version: job.version, action: "submit" }));
    expect(sent.approvalState).toBe("in_review");
    // the person who wrote it cannot approve it; a person without job:approve cannot either
    expect((await review(t, job.id, { version: sent.version, action: "approve" })).statusCode).toBe(403);
    expect((await review(tokens["viewer"]!, job.id, { version: sent.version, action: "approve" })).statusCode).toBe(404);
    const ok = j(await review(tokens["bob"]!, job.id, { version: sent.version, action: "approve" }));
    expect(ok).toMatchObject({ approvalState: "approved", approvedAt: expect.any(String) });
    const live = await patch(t, `/api/v1/jobs/${job.id}`, { version: ok.version, publicationStatus: "published" });
    expect(live.statusCode).toBe(200);

    // the owner is the one person who can publish at once (the audit trail shows who approved)
    const o = await post(tokens["owner"]!, "/api/v1/jobs", { employerId: e, title: "Owner posted", country: "DE", publicationStatus: "published" });
    expect(o.statusCode).toBe(201);
    expect(j(o)).toMatchObject({ approvalState: "approved", publicationStatus: "published" });
    const trail = (await admin.query("SELECT action FROM audit_events WHERE subject_id=$1 ORDER BY at", [job.id])).rows.map((r) => r.action);
    expect(trail).toEqual(expect.arrayContaining(["job.created", "job.review_submit", "job.review_approve"]));
  });

  it("LIFECYCLE: an approver cannot approve the job they wrote themselves; someone else (the owner) can", async () => {
    const bob = tokens["bob"]!;
    const job = await newJob(bob, await newEmployer(bob), { title: "Bob's own job" });
    const sent = j(await review(bob, job.id, { version: job.version, action: "submit" }));
    const self = await review(bob, job.id, { version: sent.version, action: "approve" });
    expect(self.statusCode).toBe(403);
    expect((await admin.query("SELECT approval_state FROM jobs WHERE id=$1", [job.id])).rows[0].approval_state).toBe("in_review");
    const ok = j(await review(tokens["owner"]!, job.id, { version: sent.version, action: "approve" }));
    expect(ok.approvalState).toBe("approved");
    expect((await admin.query("SELECT approved_by FROM jobs WHERE id=$1", [job.id])).rows[0].approved_by).toBe(ids.owner);
  });

  it("LIFECYCLE: sending a job back needs a written reason and is impossible while it is live", async () => {
    const t = tokens["alice"]!;
    const job = await newJob(t, await newEmployer(t));
    const sent = j(await review(t, job.id, { version: job.version, action: "submit" }));
    expect((await review(tokens["bob"]!, job.id, { version: sent.version, action: "return" })).statusCode).toBe(422);
    const back = j(await review(tokens["bob"]!, job.id, { version: sent.version, action: "return", note: "Salary is missing a currency" }));
    expect(back).toMatchObject({ approvalState: "draft", reviewNote: "Salary is missing a currency" });

    const live = await liveJob(t, await newEmployer(t));
    const r = await review(tokens["bob"]!, live.id, { version: live.version, action: "return", note: "Take it down please" });
    expect(r.statusCode).toBe(409);
    expect(j(r).error.code).toBe("rule.job_pause_first");
    // a stale version is a conflict, not a silent overwrite
    expect((await review(t, job.id, { version: 1, action: "submit" })).statusCode).toBe(409);
  });

  it("LIFECYCLE: what is live cannot be edited; a paused job that is edited is withdrawn and needs approval again", async () => {
    const t = tokens["alice"]!;
    const live = await liveJob(t, await newEmployer(t), { title: "Plumber" });
    const lock = await patch(t, `/api/v1/jobs/${live.id}`, { version: live.version, title: "Master plumber" });
    expect(lock.statusCode).toBe(409);
    expect(j(lock).error.code).toBe("rule.job_live_locked");
    // head-count, deadline and the salary switch are operational and stay editable
    const ops = j(await patch(t, `/api/v1/jobs/${live.id}`, { version: live.version, positions: 7, deadline: "2099-01-01" }));
    expect(ops).toMatchObject({ positions: 7, approvalState: "approved", publicationStatus: "published" });

    const paused = j(await patch(t, `/api/v1/jobs/${live.id}`, { version: ops.version, publicationStatus: "paused" }));
    const edited = j(await patch(t, `/api/v1/jobs/${live.id}`, { version: paused.version, title: "Master plumber" }));
    expect(edited).toMatchObject({ title: "Master plumber", approvalState: "draft", publicationStatus: "draft", approvedAt: null });
    expect((await patch(t, `/api/v1/jobs/${live.id}`, { version: edited.version, publicationStatus: "published" })).statusCode).toBe(409);

    // closed jobs are history
    const done = await liveJob(t, await newEmployer(t));
    const filled = j(await patch(t, `/api/v1/jobs/${done.id}`, { version: done.version, publicationStatus: "filled" }));
    const closed = await patch(t, `/api/v1/jobs/${done.id}`, { version: filled.version, description: "Changed after the fact" });
    expect(closed.statusCode).toBe(409);
    expect(j(closed).error.code).toBe("rule.job_closed_locked");
  });

  it("LIFECYCLE: the database itself refuses a live unapproved job and a self-approval, even for a script with full access", async () => {
    const t = tokens["alice"]!;
    const job = await newJob(t, await newEmployer(t));
    await expect(admin.query("UPDATE jobs SET publication_status = 'published' WHERE id=$1", [job.id])).rejects.toMatchObject({ code: "P0001", hint: "rule.job_not_approved" });
    await expect(admin.query("UPDATE jobs SET approval_state = 'approved' WHERE id=$1", [job.id])).rejects.toMatchObject({ code: "42501" });
    // nothing was live at any point
    expect((await anon(`/api/v1/public/jobs/${job.id}`)).statusCode).toBe(404);
  });

  it("TAILOR RULE: a sex requirement exists only with the employer's own words; the trade category never implies one", async () => {
    const t = tokens["alice"]!;
    const e = await newEmployer(t);
    const tailor = await newJob(t, e, { title: "Tailor", category: "tailor_seamstress" });
    expect(tailor).toMatchObject({ category: "tailor_seamstress", genderRequirement: "any", genderStatement: null });

    const noWords = await post(t, "/api/v1/jobs", { employerId: e, title: "Seamstress", country: "DE", category: "tailor_seamstress", genderRequirement: "female" });
    expect(noWords.statusCode).toBe(422);
    expect(JSON.stringify(j(noWords).error.issues)).toContain("genderStatement");
    const withWords = await post(t, "/api/v1/jobs", { employerId: e, title: "Seamstress", country: "DE", category: "tailor_seamstress", genderRequirement: "female",
      genderStatement: "The employer's e-mail of 3 March says the workshop is for women only." });
    expect(withWords.statusCode).toBe(201);
    expect(j(withWords)).toMatchObject({ genderRequirement: "female", genderStatement: expect.stringContaining("workshop") });

    // clearing the statement while keeping the requirement is refused; going back to "any" is allowed
    const cur = j(withWords);
    expect((await patch(t, `/api/v1/jobs/${cur.id}`, { version: cur.version, genderRequirement: "female", genderStatement: null })).statusCode).toBe(422);
    expect((await patch(t, `/api/v1/jobs/${cur.id}`, { version: cur.version, genderRequirement: "any", genderStatement: null })).statusCode).toBe(200);
    // the table refuses it as well, whoever writes
    await expect(admin.query("UPDATE jobs SET gender_requirement = 'female', gender_statement = NULL WHERE id=$1", [tailor.id]))
      .rejects.toMatchObject({ code: "23514", constraint: "jobs_gender_needs_statement" });

    expect((await post(t, "/api/v1/jobs", { employerId: e, title: "X", country: "DE", category: "wizard" })).statusCode).toBe(422);
  });

  it("filters the staff list by category and by approval state", async () => {
    const t = tokens["alice"]!;
    const e = await newEmployer(t);
    const a = await newJob(t, e, { title: "Filter A", category: "welder" });
    const b = await newJob(t, e, { title: "Filter B", category: "tailor_seamstress" });
    await review(t, b.id, { version: b.version, action: "submit" });
    const byCat = j(await get(t, `/api/v1/jobs?employerId=${e}&category=welder`));
    expect(byCat.items.map((x: any) => x.id)).toEqual([a.id]);
    const inReview = j(await get(t, `/api/v1/jobs?employerId=${e}&approval=in_review`));
    expect(inReview.items.map((x: any) => x.id)).toEqual([b.id]);
    expect((await get(t, `/api/v1/jobs?approval=nope`)).statusCode).toBe(422);
  });
});
