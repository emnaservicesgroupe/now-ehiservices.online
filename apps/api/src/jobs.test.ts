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
    const job = await newJob(t, await newEmployer(t));
    const p1 = j(await patch(t, `/api/v1/jobs/${job.id}`, { version: job.version, publicationStatus: "published" }));
    expect(p1.publishedAt).toBeTruthy();
    const stale = await patch(t, `/api/v1/jobs/${job.id}`, { version: job.version, title: "Other" });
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
    const job = await newJob(t, e, { title: "Crane operator", publicationStatus: "published" });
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
    const open = await newJob(t, e, { title: `Picker ${tag}`, publicationStatus: "published", country: "RO" });
    await newJob(t, e, { title: `Picker ${tag} draft` });
    const past = await newJob(t, e, { title: `Picker ${tag} past`, publicationStatus: "published" });
    await admin.query("UPDATE jobs SET deadline = current_date - 1 WHERE id=$1", [past.id]);

    const list = await anon(`/api/v1/public/jobs?q=${tag}`);
    expect(list.statusCode).toBe(200);
    const body = j(list);
    expect(body.items.map((x: any) => x.id)).toEqual([open.id]);
    expect(list.body).not.toContain(name);
    expect(list.body).not.toContain(e);
    expect(body.items[0]).toMatchObject({ salaryMin: null, salaryMax: null, currency: null });
    expect(body.items[0]).not.toHaveProperty("employerId");

    await patch(t, `/api/v1/jobs/${open.id}`, { version: open.version, salaryPublic: true });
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
});
