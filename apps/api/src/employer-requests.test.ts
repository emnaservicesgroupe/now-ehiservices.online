import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Employer requests, one active reservation, revoke/restore (blueprint §09, C07, T19–T21, T25) on a real PostgreSQL, as the app role.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_requests";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: employer requests and reservations", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // owner holds *:*; alice records requests on her candidates; bob has the same rights but sees none of alice's candidates;
  // plain sees alice's candidates (assigned) but holds no request permission.
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), plain: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", bob: "", plain: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object, key: string = randomUUID()) =>
    app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": key }), payload: body });
  const get = (who: Who, url: string) => app.inject({ url, headers: h(who) });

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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, `${k}@as.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string, kind: string) =>
      admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,$3)", [u, p, kind]);
    await grant(ids.owner, "*:*", "all");
    for (const u of [ids.alice, ids.bob]) {
      for (const p of ["candidate:view", "candidate:create"]) await grant(u, p, "created");
      for (const p of ["employer_request:view", "employer_request:create", "employer_request:update", "employer:view", "employer:create"]) await grant(u, p, "all");
    }
    await grant(ids.plain, "candidate:view", "all");

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@as.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  const cand = async (who: Who = "alice") =>
    j(await post(who, "/api/v1/candidates", { legalEntityId: E1, givenNames: "Arta", familyName: `Kola ${randomUUID().slice(0, 4)}` })).id as string;
  const employer = async (name: string) =>
    j(await post("alice", "/api/v1/employers", { legalEntityId: E1, name: `${name} ${randomUUID().slice(0, 4)}` })).id as string;
  const request = (who: Who, employerId: string, candidateId: string, extra: object = {}) =>
    post(who, "/api/v1/employer-requests", { employerId, candidateId, contactName: "Ana HR", channel: "email", comment: "Strong fit", ...extra });
  const decide = (who: Who, id: string, version: number, action: string, extra: object = {}) =>
    post(who, `/api/v1/employer-requests/${id}/decision`, { version, action, ...extra });

  it("staff record a request once per employer and candidate; the office box lists it until decided (T19)", async () => {
    const c = await cand(); const e1 = await employer("Hotel Adriatik");
    const r = await request("alice", e1, c);
    expect(r.statusCode).toBe(201);
    const req1 = j(r);
    expect(req1).toMatchObject({ state: "pending", channel: "email", contactName: "Ana HR", createdByName: "alice", reservation: null, access: null });
    const dup = await request("alice", e1, c);
    expect(dup.statusCode).toBe(409);
    expect(j(dup).error).toMatchObject({ code: "rule.request_exists", existingId: req1.id });
    const box = j(await get("owner", "/api/v1/employer-requests?state=open"));
    expect(box.items.map((x: any) => x.id)).toContain(req1.id);
    expect(box.total).toBe(box.items.length);
    // bob has request rights but cannot see alice's candidate: no request, no data
    expect((await request("bob", e1, c)).statusCode).toBe(404);
    expect(j(await get("bob", "/api/v1/employer-requests")).items).toEqual([]);
    // plain sees the candidate but not requests
    expect(j(await get("plain", `/api/v1/employer-requests?candidateId=${c}`)).items).toEqual([]);
    // staff cannot approve or reject; the office can ask for information and withdraw, with a reason
    expect((await decide("alice", req1.id, 1, "approve", { reservationDays: 14 })).statusCode).toBe(403);
    expect(j(await decide("alice", req1.id, 1, "needs_info")).error.code).toBe("rule.request_reason");
    const ni = await decide("alice", req1.id, 1, "needs_info", { reason: "Need the start date" });
    expect(j(ni)).toMatchObject({ state: "needs_info", stateReason: "Need the start date" });
    expect(j(await get("owner", "/api/v1/employer-requests?state=open")).items.map((x: any) => x.id)).toContain(req1.id);
  });

  it("two employers approved at the same moment: one reservation, a clear answer for the other (T20)", async () => {
    const c = await cand(); const e1 = await employer("Hotel A"); const e2 = await employer("Hotel B");
    const r1 = j(await request("alice", e1, c)); const r2 = j(await request("alice", e2, c));
    const [a, b] = await Promise.all([
      decide("owner", r1.id, 1, "approve", { reservationDays: 14 }),
      decide("owner", r2.id, 1, "approve", { reservationDays: 14 }),
    ]);
    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes).toEqual([200, 409]);
    const lost = a.statusCode === 409 ? a : b;
    const won = a.statusCode === 200 ? j(a) : j(b);
    expect(j(lost).error).toMatchObject({ code: "rule.candidate_reserved", reservedFor: won.employer.name });
    expect(won).toMatchObject({ state: "approved", decidedByName: "owner", reservation: { state: "active" }, access: { fields: ["name", "professional"], revokedAt: null } });
    expect((await admin.query("SELECT count(*)::int AS n FROM candidate_reservations WHERE candidate_id=$1 AND state='active'", [c])).rows[0].n).toBe(1);
    const av = j(await get("alice", `/api/v1/candidates/${c}/availability`));
    expect(av).toMatchObject({ state: "reserved", employerName: won.employer.name, requestId: won.id });
    // the other request stays open (several employers may still be in contact); approving again is refused the same way
    const other = won.id === r1.id ? r2 : r1;
    expect(j(await get("owner", `/api/v1/employer-requests?candidateId=${c}`)).items.find((x: any) => x.id === other.id).state).toBe("pending");
    expect(j(await decide("owner", other.id, 1, "approve", { reservationDays: 7 })).error.code).toBe("rule.candidate_reserved");
    // once the first reservation is released, the other can be approved
    expect((await post("alice", `/api/v1/candidates/${c}/reservation/release`, { reason: "Employer chose someone else" })).statusCode).toBe(403);
    expect(j(await post("owner", `/api/v1/candidates/${c}/reservation/release`, { reason: "Employer chose someone else" })).state).toBe("available");
    expect(j(await decide("owner", other.id, 1, "approve", { reservationDays: 7, fields: ["name", "professional", "contact"] }))).toMatchObject({
      state: "approved", access: { fields: ["name", "professional", "contact"] } });
  });

  it("a lapsed reservation no longer blocks anyone", async () => {
    const c = await cand(); const e1 = await employer("Farm A"); const e2 = await employer("Farm B");
    const r1 = j(await request("alice", e1, c)); const r2 = j(await request("alice", e2, c));
    await decide("owner", r1.id, 1, "approve", { reservationDays: 3 });
    await admin.query("UPDATE candidate_reservations SET starts_at = now() - interval '5 days', ends_at = now() - interval '1 day' WHERE request_id=$1", [r1.id]);
    expect(j(await get("alice", `/api/v1/candidates/${c}/availability`)).state).toBe("available");
    expect(j(await decide("owner", r2.id, 1, "approve", { reservationDays: 3 })).state).toBe("approved");
    expect((await admin.query("SELECT state FROM candidate_reservations WHERE request_id=$1", [r1.id])).rows[0].state).toBe("expired");
  });

  it("revoking ends the grant and reservation but keeps the request and history; restore is explicit (T21)", async () => {
    const c = await cand(); const e1 = await employer("Resort");
    const r = j(await request("alice", e1, c));
    await decide("owner", r.id, 1, "approve", { reservationDays: 30 });
    expect((await post("alice", `/api/v1/employer-requests/${r.id}/revoke`, { reason: "Candidate asked" })).statusCode).toBe(403);
    const rv = j(await post("owner", `/api/v1/employer-requests/${r.id}/revoke`, { reason: "Candidate asked" }));
    expect(rv).toMatchObject({ state: "revoked", reservation: { state: "released" }, access: { fields: ["name", "professional"] } });
    expect(rv.access.revokedAt).not.toBeNull();
    expect(j(await get("alice", `/api/v1/candidates/${c}/availability`)).state).toBe("available");
    // a repeat changes nothing
    await post("owner", `/api/v1/employer-requests/${r.id}/revoke`, { reason: "again" });
    const hist = j(await get("alice", `/api/v1/employer-requests/${r.id}/history`)).items;
    expect(hist.map((x: any) => x.to)).toEqual(["pending", "approved", "revoked"]);
    expect(hist[2]).toMatchObject({ actor: "owner", reason: "Candidate asked" });
    // revoked is not "rejected": the employer may ask again with a new request
    const again = await request("alice", e1, c);
    expect(again.statusCode).toBe(201);
    // ...which blocks restoring the old one, so there are never two live grants
    expect(j(await post("owner", `/api/v1/employer-requests/${r.id}/restore`, { reservationDays: 10 })).error.code).toBe("rule.request_exists");
    await decide("alice", j(again).id, 1, "withdraw", { reason: "Duplicate of the old request" });
    const rs = j(await post("owner", `/api/v1/employer-requests/${r.id}/restore`, { reason: "Candidate agreed again", reservationDays: 10 }));
    expect(rs).toMatchObject({ reserved: true, request: { state: "approved", reservation: { state: "active" }, access: { revokedAt: null } } });
    expect((await admin.query("SELECT count(*)::int AS n FROM employer_access_grants WHERE request_id=$1", [r.id])).rows[0].n).toBe(2);
  });

  it("each employer's request keeps its own state (T25); a stale version is refused", async () => {
    const c = await cand(); const e1 = await employer("Bakery"); const e2 = await employer("Factory");
    const r1 = j(await request("alice", e1, c)); const r2 = j(await request("alice", e2, c));
    await decide("owner", r1.id, 1, "reject", { reason: "Not hiring now" });
    expect(j(await get("alice", `/api/v1/employer-requests?candidateId=${c}`)).items.map((x: any) => [x.employer.id, x.state]).sort())
      .toEqual([[e1, "rejected"], [e2, "pending"]].sort());
    const stale = await decide("owner", r2.id, 9, "approve", { reservationDays: 5 });
    expect(j(stale).error).toMatchObject({ code: "conflict.version", currentVersion: 1 });
    expect(j(await decide("owner", r1.id, 2, "approve", { reservationDays: 5 })).error.code).toBe("rule.request_not_open");
  });

  it("the app role cannot write requests, reservations or grants directly", async () => {
    await expect(appPool.query("INSERT INTO candidate_reservations (candidate_id, request_id, employer_id, ends_at, created_by) VALUES ($1,$1,$1,now(),$1)", [randomUUID()]))
      .rejects.toThrow(/permission denied/);
    await expect(appPool.query("UPDATE employer_requests SET state='approved'")).rejects.toThrow(/permission denied/);
    await expect(appPool.query("DELETE FROM employer_access_grants")).rejects.toThrow(/permission denied/);
  });
});

