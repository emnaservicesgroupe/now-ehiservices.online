import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { APPLICATION_STATUSES, TRANSITIONS } from "@globe-bridge/workflows";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Employers + employer applications, end to end: HTTP -> API -> PostgreSQL (RLS, triggers, history).
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_recruitment";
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

describe.skipIf(!adminUrl)("employers and employer applications", () => {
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
  const transition = (t: string, id: string, version: number, status: string, extra: object = {}) =>
    post(t, `/api/v1/applications/${id}/transition`, { version, status, ...extra }, null);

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

  // ---------------------------------------------------------------- the bug we were asked to fix, as a regression test
  it("REGRESSION: submitting a candidate to an employer saves 'applied' in the database and it survives a fresh read", async () => {
    const t = tokens["alice"]!;
    const c = await newCandidate(t);
    const e = await newEmployer(t);
    const r = await apply(t, c, e, "Welder");
    expect(r.statusCode).toBe(201);
    const a = j(r);
    expect(a.status).toBe("applied");
    expect(a.employerName).toBeTruthy();
    expect(a.submittedByName).toBe("Alice");

    // Read straight from the database as the superuser: not a cache, not the response body.
    const row = (await admin.query("SELECT status, submitted_by FROM employer_applications WHERE id=$1", [a.id])).rows[0];
    expect(row).toEqual({ status: "applied", submitted_by: ids.alice });

    // A brand-new request (same as refreshing the page or another device) sees the same thing.
    const list = j(await get(tokens["alice"]!, `/api/v1/candidates/${c}/applications`));
    expect(list.items).toHaveLength(1);
    expect(list.items[0].status).toBe("applied");
    expect(list.items[0].id).toBe(a.id);

    // Audit + history written in the same transaction.
    const hist = j(await get(t, `/api/v1/applications/${a.id}/history`)).items;
    expect(hist).toHaveLength(1);
    expect(hist[0]).toMatchObject({ from: null, to: "applied", kind: "created", changedByName: "Alice" });
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE action='application.submitted' AND subject_id=$1", [a.id])).rows[0].n).toBe(1);
  });

  it("assigning an employer alone is not an application: nothing exists until the candidate is submitted", async () => {
    const t = tokens["alice"]!;
    const c = await newCandidate(t, "Unsubmitted");
    await newEmployer(t);
    const list = j(await get(t, `/api/v1/candidates/${c}/applications`));
    expect(list.items).toEqual([]);
  });

  it("the client cannot choose the status, the submitter or the entity at submission time (mass assignment)", async () => {
    const t = tokens["alice"]!;
    const c = await newCandidate(t, "Mass");
    const e = await newEmployer(t);
    for (const extra of [{ status: "accepted" }, { submittedBy: ids.bob }, { legalEntityId: randomUUID() }, { isPrimary: true }]) {
      const r = await post(t, `/api/v1/candidates/${c}/applications`, { employerId: e, position: "Welder", ...extra });
      expect(r.statusCode).toBe(422);
    }
    expect(j(await get(t, `/api/v1/candidates/${c}/applications`)).items).toHaveLength(0);
  });

  it("prevents duplicate applications for the same employer and position (case and spacing insensitive), but allows another position or employer", async () => {
    const t = tokens["alice"]!;
    const c = await newCandidate(t, "Dup");
    const e1 = await newEmployer(t);
    const e2 = await newEmployer(t);
    expect((await apply(t, c, e1, "Welder")).statusCode).toBe(201);
    const dup = await apply(t, c, e1, "  welder ");
    expect(dup.statusCode).toBe(409);
    expect(j(dup).error.code).toBe("conflict.duplicate_application");
    expect((await apply(t, c, e1, "Pipe fitter")).statusCode).toBe(201);
    expect((await apply(t, c, e2, "Welder")).statusCode).toBe(201);
    expect(j(await get(t, `/api/v1/candidates/${c}/applications`)).items).toHaveLength(3);
  });

  it("is idempotent: a double click with the same key creates one application; the key is mandatory", async () => {
    const t = tokens["alice"]!;
    const c = await newCandidate(t, "Twice");
    const e = await newEmployer(t);
    const k = key();
    const [r1, r2] = await Promise.all([
      post(t, `/api/v1/candidates/${c}/applications`, { employerId: e, position: "Mason" }, k),
      post(t, `/api/v1/candidates/${c}/applications`, { employerId: e, position: "Mason" }, k),
    ]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([201, 201]);
    expect(j(r1).id).toBe(j(r2).id);
    expect(j(await get(t, `/api/v1/candidates/${c}/applications`)).items).toHaveLength(1);
    const noKey = await post(t, `/api/v1/candidates/${c}/applications`, { employerId: e, position: "Other" }, null);
    expect(noKey.statusCode).toBe(422);
  });

  it("refuses an inactive employer and an unknown employer", async () => {
    const t = tokens["alice"]!;
    const c = await newCandidate(t, "Inactive");
    const e = await newEmployer(t);
    const emp = j(await get(t, "/api/v1/employers?q=Employer")).items.find((x: { id: string }) => x.id === e);
    const off = await app.inject({ method: "PATCH", url: `/api/v1/employers/${e}`, headers: bearer(t), payload: { version: emp.version, status: "inactive" } });
    expect(off.statusCode).toBe(200);
    const r = await apply(t, c, e);
    expect(r.statusCode).toBe(422);
    expect(j(r).error.code).toBe("workflow.employer_inactive");
    expect((await apply(t, c, randomUUID())).statusCode).toBe(404);
  });

  // ---------------------------------------------------------------- state machine
  it("follows the allowed path, records every change, and keeps the status after a refresh", async () => {
    const t = tokens["alice"]!;
    const c = await newCandidate(t, "Path");
    const e = await newEmployer(t);
    let a = j(await apply(t, c, e));
    for (const next of ["waiting_review", "interview_scheduled", "interview_completed", "accepted"]) {
      const r = await transition(t, a.id, a.version, next);
      expect(r.statusCode, next).toBe(200);
      a = j(r);
      expect(a.status).toBe(next);
    }
    expect(j(await get(t, `/api/v1/candidates/${c}/applications`)).items[0].status).toBe("accepted");
    const hist = j(await get(t, `/api/v1/applications/${a.id}/history`)).items;
    expect(hist.map((h: { to: string }) => h.to)).toEqual(["applied", "waiting_review", "interview_scheduled", "interview_completed", "accepted"]);
    expect(hist.map((h: { kind: string }) => h.kind)).toEqual(["created", "transition", "transition", "transition", "transition"]);
  });

  it("refuses an illegal jump with the list of allowed next statuses, and changes nothing", async () => {
    const t = tokens["alice"]!;
    const c = await newCandidate(t, "Jump");
    const e = await newEmployer(t);
    let a = j(await apply(t, c, e));
    a = j(await transition(t, a.id, a.version, "documents_required"));
    const r = await transition(t, a.id, a.version, "accepted"); // documents must be back under review first
    expect(r.statusCode).toBe(422);
    const err = j(r).error;
    expect(err.code).toBe("workflow.invalid_transition");
    expect(err.allowed).toEqual(TRANSITIONS["documents_required"]);
    expect((await admin.query("SELECT status FROM employer_applications WHERE id=$1", [a.id])).rows[0].status).toBe("documents_required");
    expect((await transition(t, a.id, a.version, "documents_required")).statusCode).toBe(422); // no-op change
  });

  it("requires a reason for rejected, withdrawn and cancelled; terminal states cannot be left", async () => {
    const t = tokens["alice"]!;
    const e = await newEmployer(t);
    for (const status of ["rejected", "withdrawn", "cancelled"]) {
      const c = await newCandidate(t, `Reason-${status}`);
      const a = j(await apply(t, c, e, `Job ${status}`));
      const waiting = j(await transition(t, a.id, a.version, "waiting_review"));
      const noReason = await transition(t, a.id, waiting.version, status);
      expect(noReason.statusCode, status).toBe(422);
      expect(j(noReason).error.code).toBe("workflow.reason_required");
      const blank = await transition(t, a.id, waiting.version, status, { reason: "   " });
      expect(blank.statusCode).toBe(422);
      const ok = await transition(t, a.id, waiting.version, status, { reason: "Employer closed the vacancy" });
      expect(ok.statusCode, status).toBe(200);
      const done = j(ok);
      expect(done.status).toBe(status);
      expect(done.nextStatuses).toEqual([]);
      const back = await transition(t, a.id, done.version, "waiting_review");
      expect(back.statusCode).toBe(422);
      const hist = j(await get(t, `/api/v1/applications/${a.id}/history`)).items;
      expect(hist.at(-1)).toMatchObject({ to: status, reason: "Employer closed the vacancy" });
    }
  });

  it("detects a stale version (409) and lets exactly one of two simultaneous changes win", async () => {
    const t = tokens["alice"]!;
    const c = await newCandidate(t, "Race");
    const e = await newEmployer(t);
    const a = j(await apply(t, c, e));
    const [r1, r2] = await Promise.all([
      transition(t, a.id, a.version, "waiting_review"),
      transition(tokens["bob"]!, a.id, a.version, "waiting_review"), // Bob cannot see this candidate at all
    ]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 404]);
    const stale = await transition(t, a.id, a.version, "on_hold", { note: "late" });
    expect(stale.statusCode).toBe(409);
    expect(j(stale).error.currentVersion).toBeGreaterThan(a.version);

    // Two simultaneous changes by the SAME actor with the same version: exactly one is applied.
    const cur = j(await get(t, `/api/v1/candidates/${c}/applications`)).items[0];
    const [x, y] = await Promise.all([
      transition(t, a.id, cur.version, "on_hold"),
      transition(t, a.id, cur.version, "interview_scheduled"),
    ]);
    expect([x.statusCode, y.statusCode].sort()).toEqual([200, 409]);
  });

  it("the TypeScript state machine and the database transition table are identical (no drift)", async () => {
    const rows = (await admin.query("SELECT from_status, to_status FROM application_transitions")).rows as Array<{ from_status: string; to_status: string }>;
    const db = new Set(rows.map((r) => `${r.from_status}>${r.to_status}`));
    const ts = new Set(APPLICATION_STATUSES.flatMap((f) => TRANSITIONS[f].map((t) => `${f}>${t}`)));
    expect([...db].sort()).toEqual([...ts].sort());
  });

  it("the database refuses illegal changes even when the API is bypassed", async () => {
    const t = tokens["alice"]!;
    const c = await newCandidate(t, "Bypass");
    const e = await newEmployer(t);
    let a = j(await apply(t, c, e));
    a = j(await transition(t, a.id, a.version, "documents_required"));
    // Each attempt runs in its own rolled-back transaction as Alice, using the application role directly (no API in between).
    const attempt = async (sql: string, params: unknown[] = []) => {
      const client = await appPool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.actor_id', $1, true)", [ids.alice]);
        return await client.query(sql, params).then((r) => ({ ok: true as const, rows: r.rowCount }), (err: Error) => ({ ok: false as const, error: err.message }));
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    };
    // Sanity: the setup really can update (otherwise "rejected" below would prove nothing).
    expect(await attempt("UPDATE employer_applications SET status='waiting_review' WHERE id=$1", [a.id])).toEqual({ ok: true, rows: 1 });
    expect(await attempt("UPDATE employer_applications SET status='accepted' WHERE id=$1", [a.id])).toMatchObject({ ok: false, error: expect.stringMatching(/not allowed/) });
    expect(await attempt("UPDATE employer_applications SET status='completed' WHERE id=$1", [a.id])).toMatchObject({ ok: false });
    expect(await attempt("UPDATE employer_applications SET status='rejected' WHERE id=$1", [a.id])).toMatchObject({ ok: false, error: expect.stringMatching(/reason/i) });
    expect(await attempt("UPDATE employer_applications SET is_primary=true WHERE id=$1", [a.id])).toMatchObject({ ok: false });
    expect(await attempt("UPDATE employer_applications SET employer_id=$2 WHERE id=$1", [a.id, randomUUID()])).toMatchObject({ ok: false, error: expect.stringMatching(/permission denied/) });
    expect(await attempt("DELETE FROM employer_applications WHERE id=$1", [a.id])).toMatchObject({ ok: false, error: expect.stringMatching(/permission denied/) });
    expect(await attempt("UPDATE application_status_history SET reason='x'")).toMatchObject({ ok: false });
    expect(await attempt("DELETE FROM application_status_history")).toMatchObject({ ok: false });
    expect(await attempt("INSERT INTO application_status_history (application_id, candidate_id, to_status, kind) VALUES ($1,$2,'accepted','transition')", [a.id, c])).toMatchObject({ ok: false });
    expect((await admin.query("SELECT status FROM employer_applications WHERE id=$1", [a.id])).rows[0].status).toBe("documents_required");
  });

  // ---------------------------------------------------------------- several employers for one candidate
  it("keeps applications to different employers independent: one rejection does not touch the others", async () => {
    const t = tokens["alice"]!;
    const c = await newCandidate(t, "Multi");
    const [eA, eB, eC] = [await newEmployer(t), await newEmployer(t), await newEmployer(t)];
    const a = j(await apply(t, c, eA));
    const b = j(await apply(t, c, eB));
    const cc = j(await apply(t, c, eC));
    const aw = j(await transition(t, a.id, a.version, "waiting_review"));
    await transition(t, a.id, aw.version, "rejected", { reason: "Not enough experience" });
    const bw = j(await transition(t, b.id, b.version, "waiting_review"));
    const cw = j(await transition(t, cc.id, cc.version, "waiting_review"));
    const ci = j(await transition(t, cc.id, cw.version, "interview_scheduled"));
    const cd = j(await transition(t, cc.id, ci.version, "interview_completed"));
    await transition(t, cc.id, cd.version, "accepted");

    const byId = Object.fromEntries(j(await get(t, `/api/v1/candidates/${c}/applications`)).items.map((x: { id: string; status: string }) => [x.id, x.status]));
    expect(byId[a.id]).toBe("rejected");
    expect(byId[b.id]).toBe("waiting_review");
    expect(byId[cc.id]).toBe("accepted");
    expect(bw.status).toBe("waiting_review");
  });

  it("primary application: only an accepted one, only one per candidate, and it moves cleanly", async () => {
    const t = tokens["alice"]!;
    const c = await newCandidate(t, "Primary");
    const e1 = await newEmployer(t);
    const e2 = await newEmployer(t);
    const acceptOne = async (employerId: string) => {
      let a = j(await apply(t, c, employerId));
      for (const s of ["waiting_review", "interview_scheduled", "interview_completed", "accepted"]) a = j(await transition(t, a.id, a.version, s));
      return a;
    };
    const first = j(await apply(t, c, e1, "Not accepted"));
    const early = await post(t, `/api/v1/applications/${first.id}/primary`, { version: first.version }, null);
    expect(early.statusCode).toBe(422);
    expect(j(early).error.code).toBe("workflow.primary_requires_accepted");

    const a1 = await acceptOne(e1);
    const a2 = await acceptOne(e2);
    const p1 = await post(t, `/api/v1/applications/${a1.id}/primary`, { version: a1.version }, null);
    expect(p1.statusCode).toBe(200);
    expect(j(p1).isPrimary).toBe(true);
    const p2 = await post(t, `/api/v1/applications/${a2.id}/primary`, { version: a2.version }, null);
    expect(p2.statusCode).toBe(200);
    const items = j(await get(t, `/api/v1/candidates/${c}/applications`)).items as Array<{ id: string; isPrimary: boolean }>;
    expect(items.filter((x) => x.isPrimary).map((x) => x.id)).toEqual([a2.id]);

    // The primary application cannot silently stay primary after leaving "accepted".
    const cur = items.find((x) => x.id === a2.id) as unknown as { version: number };
    const hold = j(await transition(t, a2.id, cur.version, "on_hold"));
    expect(hold.isPrimary).toBe(false);
  });

  it("procedure after approval: contract signed, waiting for visa, visa received, travelled; primary stays; visa refused needs a reason", async () => {
    const t = tokens["alice"]!;
    const c = await newCandidate(t, "Procedure");
    const e = await newEmployer(t);
    let a = j(await apply(t, c, e, "Tailor"));
    for (const s of ["waiting_review", "accepted"]) a = j(await transition(t, a.id, a.version, s));
    expect(a.nextStatuses).toEqual(expect.arrayContaining(["contract_signed", "visa_applied"]));
    a = j(await post(t, `/api/v1/applications/${a.id}/primary`, { version: a.version }, null));
    expect(a.isPrimary).toBe(true);
    // Skipping straight to travelled is refused.
    expect((await transition(t, a.id, a.version, "travelled")).statusCode).toBe(422);
    for (const s of ["contract_signed", "visa_applied", "visa_received", "travelled"]) {
      const r = await transition(t, a.id, a.version, s);
      expect(r.statusCode, s).toBe(200);
      a = j(r);
      expect(a.status).toBe(s);
      expect(a.isPrimary, `primary kept at ${s}`).toBe(true);
    }
    expect(a.nextStatuses).toEqual([]);
    const hist = (j(await get(t, `/api/v1/applications/${a.id}/history`)).items as Array<{ to: string }>).map((h) => h.to);
    expect(hist.slice(-4)).toEqual(["contract_signed", "visa_applied", "visa_received", "travelled"]);

    // A second application whose visa is refused: reason required, then final, and it loses nothing else.
    const e2 = await newEmployer(t);
    let b = j(await apply(t, c, e2, "Tailor"));
    for (const s of ["waiting_review", "accepted", "visa_applied"]) b = j(await transition(t, b.id, b.version, s));
    const noReason = await transition(t, b.id, b.version, "visa_refused");
    expect(noReason.statusCode).toBe(422);
    expect(j(noReason).error.code).toBe("workflow.reason_required");
    b = j(await transition(t, b.id, b.version, "visa_refused", { reason: "Embassy refused the visa" }));
    expect(b.status).toBe("visa_refused");
    expect(b.nextStatuses).toEqual([]);
    // A refused visa can never be primary: the API refuses it, and so does the database rule behind the CHECK.
    const pr = await post(t, `/api/v1/applications/${b.id}/primary`, { version: b.version }, null);
    expect(j(pr).error.code).toBe("workflow.primary_requires_accepted");
    const rule = await admin.query("SELECT gb.application_accepted_or_later('visa_refused') AS refused, gb.application_accepted_or_later('travelled') AS travelled");
    expect(rule.rows[0]).toEqual({ refused: false, travelled: true });
  });

  // ---------------------------------------------------------------- owner correction
  it("an administrator can correct a wrong status; staff cannot; the original history is preserved", async () => {
    const t = tokens["alice"]!;
    const c = await newCandidate(t, "Correct");
    const e = await newEmployer(t);
    let a = j(await apply(t, c, e));
    a = j(await transition(t, a.id, a.version, "waiting_review"));
    a = j(await transition(t, a.id, a.version, "withdrawn", { reason: "Entered by mistake" }));
    expect((await transition(t, a.id, a.version, "waiting_review")).statusCode).toBe(422); // terminal for ordinary users

    const staff = await post(t, `/api/v1/applications/${a.id}/correct`, { version: a.version, status: "waiting_review", reason: "wrong click" }, null);
    expect(staff.statusCode).toBe(403);

    const o = tokens["owner"]!;
    const noReason = await post(o, `/api/v1/applications/${a.id}/correct`, { version: a.version, status: "waiting_review" }, null);
    expect(noReason.statusCode).toBe(422);
    const ok = await post(o, `/api/v1/applications/${a.id}/correct`, { version: a.version, status: "waiting_review", reason: "Withdrawn by mistake, candidate still interested" }, null);
    expect(ok.statusCode).toBe(200);
    expect(j(ok).status).toBe("waiting_review");

    const hist = j(await get(o, `/api/v1/applications/${a.id}/history`)).items;
    expect(hist.map((h: { to: string }) => h.to)).toEqual(["applied", "waiting_review", "withdrawn", "waiting_review"]);
    expect(hist.at(-1)).toMatchObject({ kind: "correction", changedByOwner: true, reason: "Withdrawn by mistake, candidate still interested" });
    expect(hist[2]).toMatchObject({ to: "withdrawn", reason: "Entered by mistake" }); // the wrong entry is still there
  });

  // ---------------------------------------------------------------- isolation and permissions
  it("STAFF ISOLATION: Bob cannot see, apply to, change or read the history of Alice's candidate's applications", async () => {
    const aT = tokens["alice"]!;
    const bT = tokens["bob"]!;
    const c = await newCandidate(aT, "Hidden");
    const e = await newEmployer(aT); // employers are shared reference data
    const a = j(await apply(aT, c, e));

    expect((await get(bT, `/api/v1/candidates/${c}/applications`)).statusCode).toBe(404);
    expect((await apply(bT, c, e, "Other job")).statusCode).toBe(404);
    expect((await get(bT, `/api/v1/applications/${a.id}/history`)).statusCode).toBe(404);
    expect((await transition(bT, a.id, a.version, "waiting_review")).statusCode).toBe(404);
    expect((await post(bT, `/api/v1/applications/${a.id}/primary`, { version: a.version }, null)).statusCode).toBe(404);
    const sum = j(await get(bT, "/api/v1/applications/summary"));
    expect(sum.applications).toBe(0);
    expect(sum.candidatesWithApplications).toBe(0);
    expect((await admin.query("SELECT status FROM employer_applications WHERE id=$1", [a.id])).rows[0].status).toBe("applied");
  });

  it("deny by default: no application permission means no reads and no writes; every route requires sign-in", async () => {
    const t = tokens["alice"]!;
    const c = await newCandidate(t, "Perms");
    const e = await newEmployer(t);
    const a = j(await apply(t, c, e));
    // The viewer can see applications in general but, owning no candidate scope, sees none of Alice's.
    expect(j(await get(tokens["viewer"]!, "/api/v1/applications/summary")).applications).toBe(0);
    const create = await post(tokens["viewer"]!, "/api/v1/employers", { legalEntityId: E1, name: "Nope Ltd" });
    expect(create.statusCode).toBe(403);
    for (const url of ["/api/v1/employers", "/api/v1/applications/summary", `/api/v1/applications/${a.id}/history`, `/api/v1/candidates/${c}/applications`]) {
      expect((await app.inject({ url })).statusCode, url).toBe(401);
    }
    expect((await app.inject({ method: "POST", url: `/api/v1/applications/${a.id}/transition`, payload: { version: 1, status: "waiting_review" } })).statusCode).toBe(401);
  });

  // ---------------------------------------------------------------- employers
  it("creates, lists, searches and updates employers; duplicate names are refused; stale versions get 409", async () => {
    const t = tokens["alice"]!;
    const name = `Unique Corp ${randomUUID().slice(0, 6)}`;
    const k = key();
    const r1 = await post(t, "/api/v1/employers", { legalEntityId: E1, name, country: "Romania" }, k);
    expect(r1.statusCode).toBe(201);
    const replay = await post(t, "/api/v1/employers", { legalEntityId: E1, name, country: "Romania" }, k);
    expect(j(replay).id).toBe(j(r1).id);
    const dup = await post(t, "/api/v1/employers", { legalEntityId: E1, name: name.toUpperCase() });
    expect(dup.statusCode).toBe(409);
    expect(j(dup).error.code).toBe("conflict.duplicate_employer");

    const found = j(await get(t, `/api/v1/employers?q=${encodeURIComponent(name.slice(0, 12))}`));
    expect(found.items.some((x: { id: string }) => x.id === j(r1).id)).toBe(true);
    const patch = await app.inject({ method: "PATCH", url: `/api/v1/employers/${j(r1).id}`, headers: bearer(t), payload: { version: j(r1).version, country: "Hungary" } });
    expect(patch.statusCode).toBe(200);
    expect(j(patch).country).toBe("Hungary");
    const stale = await app.inject({ method: "PATCH", url: `/api/v1/employers/${j(r1).id}`, headers: bearer(t), payload: { version: j(r1).version, country: "Italy" } });
    expect(stale.statusCode).toBe(409);
    const bad = await post(t, "/api/v1/employers", { legalEntityId: E1, name: "X" });
    expect(bad.statusCode).toBe(422);
  });

  // ---------------------------------------------------------------- dashboard numbers
  it("the summary counts applications and distinct candidates separately and agrees with the database", async () => {
    const o = tokens["owner"]!;
    const s = j(await get(o, "/api/v1/applications/summary"));
    const total = (await admin.query("SELECT count(*)::int AS n FROM employer_applications")).rows[0].n;
    const distinct = (await admin.query("SELECT count(DISTINCT candidate_id)::int AS n FROM employer_applications")).rows[0].n;
    expect(s.applications).toBe(total);
    expect(s.candidatesWithApplications).toBe(distinct);
    expect(s.applications).toBeGreaterThan(s.candidatesWithApplications); // several tests gave one candidate several applications
    for (const status of APPLICATION_STATUSES) {
      const n = (await admin.query("SELECT count(*)::int AS n FROM employer_applications WHERE status=$1", [status])).rows[0].n;
      expect(s.byStatus[status], status).toBe(n);
    }
    expect(Object.values(s.byStatus as Record<string, number>).reduce((x, y) => x + y, 0)).toBe(s.applications);
  });

  it("the candidate table shows the employer status next to each candidate and can filter by it, within the caller's own scope", async () => {
    const t = tokens["alice"]!;
    const tag = randomUUID().slice(0, 8);
    const e = await newEmployer(t, `Listing ${tag}`);
    const never = await newCandidate(t, `Never${tag}`);
    const sub = await newCandidate(t, `Submitted${tag}`);
    const rej = await newCandidate(t, `Rejected${tag}`);
    j(await apply(t, sub, e));
    let a = j(await apply(t, rej, e));
    a = j(await transition(t, a.id, a.version, "waiting_review"));
    await transition(t, a.id, a.version, "rejected", { reason: "No vacancy" });

    const all = j(await get(t, `/api/v1/candidates?q=${tag}`)).items as Array<{ id: string; employerApplication: { status: string; employerName: string; count: number } | null }>;
    const by = Object.fromEntries(all.map((x) => [x.id, x.employerApplication]));
    expect(by[never]).toBeNull();
    expect(by[sub]).toMatchObject({ status: "applied", employerName: `Listing ${tag}`, count: 1 });
    expect(by[rej]).toMatchObject({ status: "rejected" });

    const applied = j(await get(t, `/api/v1/candidates?q=${tag}&applicationStatus=applied`));
    expect(applied.total).toBe(1);
    expect(applied.items[0].id).toBe(sub);
    expect(j(await get(t, `/api/v1/candidates?q=${tag}&applicationStatus=none`)).items.map((x: { id: string }) => x.id)).toEqual([never]);
    expect(j(await get(t, `/api/v1/candidates?q=${tag}&applicationStatus=rejected`)).total).toBe(1);
    expect((await get(t, "/api/v1/candidates?applicationStatus=bogus")).statusCode).toBe(422);
    // Someone who may not see these candidates sees none of their statuses either.
    expect(j(await get(tokens["bob"]!, `/api/v1/candidates?q=${tag}`)).total).toBe(0);
  });

  it("exposes the transition table for the UI to render only legal actions", async () => {
    const r = j(await get(tokens["alice"]!, "/api/v1/applications/transitions"));
    expect(r.transitions).toEqual(JSON.parse(JSON.stringify(TRANSITIONS)));
    expect(r.reasonRequired.sort()).toEqual(["cancelled", "rejected", "visa_refused", "withdrawn"]);
  });
});
