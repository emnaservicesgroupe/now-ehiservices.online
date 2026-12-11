import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Calendar (CAL-01, A6) on a real PostgreSQL, through the HTTP API, as the app role (RLS applies).
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_calendar";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";
const HOUR = 3_600_000;

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: calendar", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // alice and bob manage their own candidates; viewer sees every candidate and changes nothing; planner sees every event.
  const ids = { alice: randomUUID(), bob: randomUUID(), viewer: randomUUID(), planner: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { alice: "", bob: "", viewer: "", planner: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object, key: string = randomUUID()) =>
    app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": key }), payload: body });
  const get = (who: Who, url: string) => app.inject({ url, headers: h(who) });
  const patch = (who: Who, url: string, payload: object) => app.inject({ method: "PATCH", url, headers: h(who), payload });
  const cand = async (who: Who) =>
    j(await post(who, "/api/v1/candidates", { legalEntityId: E1, givenNames: "Arta", familyName: `Kola ${randomUUID().slice(0, 4)}` })).id as string;
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const range = (who: Who, extra = "") =>
    get(who, `/api/v1/calendar/events?from=${encodeURIComponent(at(-48 * HOUR))}&to=${encodeURIComponent(at(30 * 24 * HOUR))}${extra}`);
  const remindersOf = async (event: string) =>
    (await admin.query("SELECT id, offset_minutes, due_at, state FROM reminders WHERE event_id=$1 ORDER BY offset_minutes DESC", [event])).rows;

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
      await admin.query("INSERT INTO users (id, email, display_name, mfa_required) VALUES ($1,$2,$3,false)", [id, `${k}@cal.test`, k]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string, kind: string) =>
      admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,$3)", [u, p, kind]);
    for (const u of [ids.alice, ids.bob]) for (const p of ["candidate:view", "candidate:create", "candidate:update"]) await grant(u, p, "created");
    await grant(ids.viewer, "candidate:view", "all");
    await grant(ids.planner, "calendar:view_all", "all");

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@cal.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  it("an event on a candidate is one row seen from the card and the calendar, with one reminder per offset", async () => {
    const c = await cand("alice");
    const startsAt = at(72 * HOUR);
    const key = randomUUID();
    const r = await post("alice", "/api/v1/calendar/events", { candidateId: c, kind: "interview", title: "Interview with employer", startsAt, location: "Tirana office" }, key);
    expect(r.statusCode).toBe(201);
    const ev = j(r);
    expect(ev).toMatchObject({ kind: "interview", status: "scheduled", timeZone: "Europe/Tirane", reminderOffsets: [1440, 60], candidate: { id: c } });
    expect(ev.reminders.map((x: any) => x.offsetMinutes)).toEqual([1440, 60]);
    // the same key replays instead of creating a second event
    const again = await post("alice", "/api/v1/calendar/events", { candidateId: c, kind: "interview", title: "Interview with employer", startsAt, location: "Tirana office" }, key);
    expect(again.headers["idempotency-replayed"]).toBe("true");
    const card = j(await get("alice", `/api/v1/candidates/${c}/events`));
    expect(card.items.map((e: any) => e.id)).toEqual([ev.id]);
    const cal = j(await range("alice"));
    expect(cal.items.filter((e: any) => e.id === ev.id)).toHaveLength(1);
    const rem = await remindersOf(ev.id);
    expect(rem.map((x) => x.offset_minutes)).toEqual([1440, 60]);
    expect(new Date(rem[0].due_at).getTime()).toBe(new Date(startsAt).getTime() - 1440 * 60_000);
  });

  it("rescheduling from either place moves the same reminders; cancelling needs a reason and stops them", async () => {
    const c = await cand("alice");
    const ev = j(await post("alice", "/api/v1/calendar/events", { candidateId: c, title: "Embassy appointment", kind: "visa", startsAt: at(96 * HOUR) }));
    const before = await remindersOf(ev.id);
    await admin.query("UPDATE reminders SET state='sent', sent_at=now() WHERE event_id=$1 AND offset_minutes=1440", [ev.id]);
    const newStart = at(120 * HOUR);
    const moved = await patch("alice", `/api/v1/calendar/events/${ev.id}`, { version: ev.version, startsAt: newStart });
    expect(moved.statusCode).toBe(200);
    const after = await remindersOf(ev.id);
    expect(after.map((x) => x.id)).toEqual(before.map((x) => x.id));                       // same rows, never duplicated
    expect(after.every((x) => x.state === "pending")).toBe(true);                           // a new time: due again
    expect(new Date(after[1].due_at).getTime()).toBe(new Date(newStart).getTime() - 60 * 60_000);
    // stale version
    expect((await patch("alice", `/api/v1/calendar/events/${ev.id}`, { version: ev.version, title: "x y" })).statusCode).toBe(409);
    // fewer reminders: the dropped one is cancelled, not deleted
    const v2 = j(moved).version;
    const fewer = j(await patch("alice", `/api/v1/calendar/events/${ev.id}`, { version: v2, reminderOffsets: [60] }));
    expect(fewer.reminders.map((x: any) => x.offsetMinutes)).toEqual([60]);
    expect((await remindersOf(ev.id)).map((x) => [x.offset_minutes, x.state])).toEqual([[1440, "cancelled"], [60, "pending"]]);
    // cancel
    const noReason = await patch("alice", `/api/v1/calendar/events/${ev.id}`, { version: fewer.version, status: "cancelled" });
    expect(noReason.statusCode).toBe(422);
    const cancelled = j(await patch("alice", `/api/v1/calendar/events/${ev.id}`, { version: fewer.version, status: "cancelled", cancelReason: "Embassy closed" }));
    expect(cancelled).toMatchObject({ status: "cancelled", cancelReason: "Embassy closed", reminders: [] });
    expect((await remindersOf(ev.id)).every((x) => x.state === "cancelled")).toBe(true);
    expect(j(await range("alice")).items.some((e: any) => e.id === ev.id)).toBe(false);
    expect(j(await range("alice", "&includeCancelled=true")).items.some((e: any) => e.id === ev.id)).toBe(true);
    // put back on the calendar
    const back = j(await patch("alice", `/api/v1/calendar/events/${ev.id}`, { version: cancelled.version, status: "scheduled" }));
    expect(back).toMatchObject({ status: "scheduled", cancelReason: null });
    expect((await remindersOf(ev.id)).map((x) => [x.offset_minutes, x.state])).toEqual([[1440, "cancelled"], [60, "pending"]]);
    const au = await admin.query("SELECT action FROM audit_events WHERE subject_type='calendar_event' AND subject_id=$1 ORDER BY id", [ev.id]);
    expect(au.rows.map((x) => x.action)).toEqual(["calendar.event_created", "calendar.event_rescheduled", "calendar.event_updated", "calendar.event_cancelled", "calendar.event_updated"]);
  });

  it("follows candidate visibility; personal events stay with their creator and assignee", async () => {
    const c = await cand("alice");
    const ev = j(await post("alice", "/api/v1/calendar/events", { candidateId: c, title: "Medical check", startsAt: at(50 * HOUR) }));
    expect(j(await range("bob")).items.some((e: any) => e.id === ev.id)).toBe(false);
    expect((await get("bob", `/api/v1/candidates/${c}/events`)).statusCode).toBe(404);
    expect((await patch("bob", `/api/v1/calendar/events/${ev.id}`, { version: ev.version, title: "Hijack" })).statusCode).toBe(404);
    expect((await post("bob", "/api/v1/calendar/events", { candidateId: c, title: "Sneak", startsAt: at(HOUR) })).statusCode).toBe(404);
    // viewer sees it but cannot change it
    expect(j(await range("viewer")).items.some((e: any) => e.id === ev.id)).toBe(true);
    expect((await patch("viewer", `/api/v1/calendar/events/${ev.id}`, { version: ev.version, title: "Changed" })).statusCode).toBe(403);
    // the planner sees every event, without the candidate's name unless allowed to see the candidate
    const seen = j(await range("planner")).items.find((e: any) => e.id === ev.id);
    expect(seen.candidate).toEqual({ id: c, fileNo: null, name: null });

    const mine = j(await post("bob", "/api/v1/calendar/events", { title: "Team meeting", startsAt: at(10 * HOUR), assigneeUserId: ids.alice }));
    expect(mine.candidate).toBeNull();
    expect(j(await range("alice")).items.some((e: any) => e.id === mine.id)).toBe(true);       // assignee
    expect(j(await range("viewer")).items.some((e: any) => e.id === mine.id)).toBe(false);
    expect(j(await range("alice", "&mine=true")).items.every((e: any) => e.assignee.id === ids.alice)).toBe(true);
  });

  it("shows a reminder when it is due, to the person the event is assigned to", async () => {
    const c = await cand("alice");
    const soon = j(await post("alice", "/api/v1/calendar/events", { candidateId: c, title: "Call candidate", startsAt: at(30 * 60_000) }));
    const later = j(await post("alice", "/api/v1/calendar/events", { candidateId: c, title: "Next week", startsAt: at(7 * 24 * HOUR) }));
    const due = j(await get("alice", "/api/v1/calendar/reminders/due")).items;
    expect(due.map((d: any) => d.event.id)).toContain(soon.id);
    expect(due.map((d: any) => d.event.id)).not.toContain(later.id);
    expect(due.find((d: any) => d.event.id === soon.id).offsetMinutes).toBe(60);
    expect(j(await get("bob", "/api/v1/calendar/reminders/due")).items).toEqual([]);
  });

  it("rejects bad input and protects what the app role cannot change", async () => {
    const c = await cand("alice");
    const bad = (body: object) => post("alice", "/api/v1/calendar/events", { candidateId: c, title: "Bad", startsAt: at(HOUR), ...body });
    expect((await bad({ endsAt: at(-HOUR) })).statusCode).toBe(422);
    expect((await bad({ timeZone: "Mars/Olympus" })).statusCode).toBe(422);
    expect((await bad({ reminderOffsets: [60, 60] })).statusCode).toBe(422);
    expect((await bad({ reminderOffsets: [1] })).statusCode).toBe(422);
    expect((await bad({ applicationId: randomUUID() })).statusCode).toBe(422);
    expect((await get("alice", `/api/v1/calendar/events?from=${encodeURIComponent(at(0))}&to=${encodeURIComponent(at(100 * 24 * HOUR))}`)).statusCode).toBe(422);
    const ev = j(await post("alice", "/api/v1/calendar/events", { candidateId: c, title: "Fixed", startsAt: at(5 * HOUR) }));
    const other = await cand("alice");
    const cl = await appPool.connect();
    try {
      await cl.query("BEGIN");
      await cl.query("SELECT set_config('app.actor_id', $1, true)", [ids.alice]);
      await expect(cl.query("UPDATE calendar_events SET candidate_id=$2 WHERE id=$1", [ev.id, other])).rejects.toMatchObject({ code: "42501" });
      await cl.query("ROLLBACK");
      await expect(cl.query("INSERT INTO reminders (event_id, offset_minutes, due_at) VALUES ($1, 5, now())", [ev.id])).rejects.toMatchObject({ code: "42501" });
      await expect(cl.query("DELETE FROM calendar_events")).rejects.toMatchObject({ code: "42501" });
    } finally { cl.release(); }
  });
});
