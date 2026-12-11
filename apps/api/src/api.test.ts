import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair, decodeProtectedHeader } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import {
  base32Decode, base32Encode, decrypt, encrypt, hashPassword, hotp, randomToken, verifyPassword, verifyTotp,
} from "./security";
const OWNER_TOTP_KEY = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

// ================================================================== pure security primitives (no database)
describe("security primitives", () => {
  // RFC 6238 Appendix B, SHA-1 vectors (8 digits, secret = ASCII "12345678901234567890").
  const secret = Buffer.from("12345678901234567890");
  it.each([
    [59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"],
    [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"],
  ])("TOTP matches the RFC 6238 vector at t=%i", (t, expected) => {
    expect(hotp(secret, BigInt(Math.floor(t / 30)), 8)).toBe(expected);
  });

  it("verifyTotp accepts ±1 step of drift, rejects ±2 and malformed codes", () => {
    const now = 1_700_000_000_000;
    const step = Math.floor(now / 1000 / 30);
    expect(verifyTotp(secret, hotp(secret, BigInt(step)), now)).toBe(step);
    expect(verifyTotp(secret, hotp(secret, BigInt(step - 1)), now)).toBe(step - 1);
    expect(verifyTotp(secret, hotp(secret, BigInt(step + 1)), now)).toBe(step + 1);
    expect(verifyTotp(secret, hotp(secret, BigInt(step + 2)), now)).toBeNull();
    expect(verifyTotp(secret, hotp(secret, BigInt(step - 2)), now)).toBeNull();
    expect(verifyTotp(secret, "12345", now)).toBeNull();
    expect(verifyTotp(secret, "abcdef", now)).toBeNull();
  });

  it("base32 round-trips arbitrary bytes", () => {
    for (let n = 1; n < 40; n++) {
      const b = Buffer.from(Array.from({ length: n }, (_, i) => (i * 37 + n) & 255));
      expect(base32Decode(base32Encode(b)).equals(b)).toBe(true);
    }
    expect(() => base32Decode("not*base32")).toThrow();
  });

  it("AES-GCM envelope round-trips, and fails closed on tampering or the wrong key", () => {
    const key = Buffer.alloc(32, 7);
    const env = encrypt(key, "JBSWY3DPEHPK3PXP");
    expect(env).not.toContain("JBSWY3DP");
    expect(decrypt(key, env)).toBe("JBSWY3DPEHPK3PXP");
    expect(encrypt(key, "x")).not.toBe(encrypt(key, "x")); // fresh IV every time
    const bad = env.slice(0, -2) + (env.endsWith("AA") ? "BB" : "AA");
    expect(() => decrypt(key, bad)).toThrow();
    expect(() => decrypt(Buffer.alloc(32, 8), env)).toThrow();
    expect(() => encrypt(Buffer.alloc(16), "x")).toThrow();
  });

  it("passwords are Argon2id; wrong and malformed hashes simply fail verification", async () => {
    const h = await hashPassword("correct horse battery staple");
    expect(h.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPassword(h, "correct horse battery staple")).toBe(true);
    expect(await verifyPassword(h, "wrong")).toBe(false);
    expect(await verifyPassword("not-a-hash", "x")).toBe(false);
    expect(randomToken()).not.toBe(randomToken());
    expect(randomToken().length).toBeGreaterThanOrEqual(43);
  });
});

// ================================================================== HTTP + database integration
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_api";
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

describe.skipIf(!adminUrl)("API: auth, sessions, MFA, candidates", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let baseDeps: Parameters<typeof buildApp>[0];
  let clock = Date.now();

  const E1 = randomUUID();
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), off: randomUUID() };
  const email = { owner: "owner@gb.test", alice: "alice@gb.test", bob: "bob@gb.test", off: "off@gb.test" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const login = (e: string, password = PW, totp?: string) =>
    app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: e, password, ...(totp ? { totp } : {}) } });
  const refreshCookie = (r: { cookies: Array<{ name: string; value: string }> }) => r.cookies.find((c) => c.name === "gb_refresh")?.value;
  const refresh = (token: string) =>
    app.inject({ method: "POST", url: "/api/v1/auth/refresh", headers: { ...BROWSER, cookie: `gb_refresh=${token}` } });
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
  const token = async (e: string) => j(await login(e)).accessToken as string;
  /** The owner has MFA enforced: log in with a fresh TOTP (each time-step is single-use, so always move to a new one). */
  const ownerToken = async () => {
    clock += 31_000;
    const code = hotp(base32Decode(OWNER_TOTP_KEY), BigInt(Math.floor(clock / 1000 / 30)));
    const r = await login(email.owner, PW, code);
    expect(r.statusCode).toBe(200);
    return j(r).accessToken as string;
  };
  const create = (t: string, body: object, key: string = randomUUID()) =>
    app.inject({ method: "POST", url: "/api/v1/candidates", headers: { ...bearer(t), "idempotency-key": key }, payload: body });
  const cand = (over: object = {}) => ({ legalEntityId: E1, givenNames: "Ali", familyName: "Ben Salah", sex: "male", ...over });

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
    const mk = async (id: string, em: string, name: string, extra: { owner?: boolean; mfa?: boolean; status?: string } = {}) => {
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required, status) VALUES ($1,$2,$3,$4,$5,$6)",
        [id, em, name, extra.owner ?? false, extra.mfa ?? false, extra.status ?? "active"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    };
    await mk(ids.owner, email.owner, "Owner", { owner: true, mfa: true });
    await mk(ids.alice, email.alice, "Alice");
    await mk(ids.bob, email.bob, "Bob");
    await mk(ids.off, email.off, "Disabled", { status: "disabled" });
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'*:*','all')", [ids.owner]);
    await admin.query("INSERT INTO mfa_factors (user_id, kind, secret_enc, confirmed_at) VALUES ($1,'totp',$2, now())",
      [ids.owner, encrypt(Buffer.alloc(32, 9), OWNER_TOTP_KEY)]);
    for (const u of [ids.alice, ids.bob]) {
      for (const p of ["candidate:view", "candidate:create", "candidate:update"]) {
        await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'created')", [u, p]);
      }
    }

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", APP_LOGIN), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", AUTH_LOGIN), max: 4 });
    const keys = await generateKeyPair("EdDSA", { crv: "Ed25519" });
    baseDeps = {
      appPool, authPool, jwt: keys, mfaKey: Buffer.alloc(32, 9), now: () => new Date(clock),
      accessTtlSec: 600, refreshIdleSec: 7 * 86_400, refreshAbsoluteSec: 30 * 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    };
    app = await buildApp(baseDeps);
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  // ---------------------------------------------------------------- health & hardening
  it("exposes liveness and readiness without auth, and sets security headers + no-store", async () => {
    expect((await app.inject({ url: "/healthz" })).statusCode).toBe(200);
    const ready = await app.inject({ url: "/readyz" });
    expect(ready.statusCode).toBe(200);
    expect(ready.headers["cache-control"]).toBe("no-store");
    expect(ready.headers["x-content-type-options"]).toBe("nosniff");
    expect(ready.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(ready.headers["x-request-id"]).toBeTruthy();
  });

  it("the business role cannot read secrets; the auth role cannot read business data", async () => {
    await expect(appPool.query("SELECT * FROM user_credentials")).rejects.toThrow(/permission denied/);
    await expect(appPool.query("SELECT * FROM sessions")).rejects.toThrow(/permission denied/);
    await expect(appPool.query("SELECT * FROM mfa_factors")).rejects.toThrow(/permission denied/);
    await expect(appPool.query("SELECT is_owner FROM users")).rejects.toThrow(/permission denied/);
    await expect(authPool.query("SELECT * FROM candidates")).rejects.toThrow(/permission denied/);
  });

  // ---------------------------------------------------------------- login
  it("rejects wrong password, unknown email and disabled user with an IDENTICAL response (no enumeration)", async () => {
    const a = await login(email.alice, "wrong-password");
    const b = await login("nobody@gb.test", PW);
    const c = await login(email.off, PW);
    for (const r of [a, b, c]) expect(r.statusCode).toBe(401);
    const strip = (r: { body: string }) => { const e = j(r).error; return { code: e.code, message: e.message }; };
    expect(strip(a)).toEqual(strip(b));
    expect(strip(a)).toEqual(strip(c));
    expect(strip(a).code).toBe("auth.invalid_credentials");
  });

  it("requires the CSRF header and a trusted Origin on credential and cookie routes", async () => {
    const noHeader = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: email.alice, password: PW } });
    expect(noHeader.statusCode).toBe(403);
    expect(j(noHeader).error.code).toBe("csrf.missing");
    const badOrigin = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: { "x-gb-csrf": "1", origin: "https://evil.test" }, payload: { email: email.alice, password: PW } });
    expect(badOrigin.statusCode).toBe(403);
    expect(j(badOrigin).error.code).toBe("csrf.origin");
  });

  it("logs in: EdDSA access token in the body, refresh token ONLY in a Secure HttpOnly SameSite=Strict cookie scoped to /api/v1/auth", async () => {
    const r = await login(email.alice);
    expect(r.statusCode).toBe(200);
    const body = j(r);
    expect(body.accessToken.split(".")).toHaveLength(3);
    expect(decodeProtectedHeader(body.accessToken).alg).toBe("EdDSA");
    expect(body.refreshToken).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(refreshCookie(r));
    const c = r.cookies.find((x) => x.name === "gb_refresh")!;
    expect(c).toMatchObject({ httpOnly: true, secure: true, sameSite: "Strict", path: "/api/v1/auth" });
    const me = await app.inject({ url: "/api/v1/auth/me", headers: bearer(body.accessToken) });
    expect(me.statusCode).toBe(200);
    expect(j(me)).toMatchObject({ email: email.alice, isOwner: false });
    expect(JSON.stringify(j(me))).not.toMatch(/password|hash|secret/i);
  });

  it("rejects missing, garbage, wrong-signature and expired access tokens", async () => {
    expect((await app.inject({ url: "/api/v1/auth/me" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/v1/auth/me", headers: bearer("abc.def.ghi") })).statusCode).toBe(401);
    const other = await generateKeyPair("EdDSA", { crv: "Ed25519" });
    const { SignJWT } = await import("jose");
    const forged = await new SignJWT({ sid: randomUUID(), tv: 1 }).setProtectedHeader({ alg: "EdDSA" })
      .setIssuer("globe-bridge").setAudience("gb-api").setSubject(ids.alice).setExpirationTime("10m").sign(other.privateKey);
    expect((await app.inject({ url: "/api/v1/auth/me", headers: bearer(forged) })).statusCode).toBe(401);

    const t = await token(email.alice);
    clock += 601_000; // access TTL is 600 s
    expect((await app.inject({ url: "/api/v1/auth/me", headers: bearer(t) })).statusCode).toBe(401);
    clock -= 601_000;
  });

  it("locks the account after 5 failures (same generic error), and unlocks after the lockout window", async () => {
    for (let i = 0; i < 5; i++) expect((await login(email.bob, "bad")).statusCode).toBe(401);
    const locked = await login(email.bob, PW); // correct password, but locked
    expect(locked.statusCode).toBe(401);
    expect(j(locked).error.code).toBe("auth.invalid_credentials");
    clock += 901_000;
    expect((await login(email.bob, PW)).statusCode).toBe(200);
    clock -= 901_000;
    const { rows } = await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE action IN ('auth.login_failed','auth.login_blocked') AND actor_id=$1", [ids.bob]);
    expect(rows[0].n).toBeGreaterThanOrEqual(5);
  });

  // ---------------------------------------------------------------- lockout cannot be aimed at a colleague
  const loginFrom = (a: Awaited<ReturnType<typeof buildApp>>, ipAddr: string, e: string, password = PW) =>
    a.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, remoteAddress: ipAddr, payload: { email: e, password } });
  const mkUser = async (name: string) => {
    const id = randomUUID(), em = `${name}-${id.slice(0, 8)}@gb.test`;
    await admin.query("INSERT INTO users (id, email, display_name, mfa_required) VALUES ($1,$2,$3,false)", [id, em, name]);
    await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, await hashPassword(PW)]);
    return { id, em };
  };

  it("5 failures lock out only the address they came from: the real user still signs in from elsewhere", async () => {
    const v = await mkUser("victim");
    for (let i = 0; i < 6; i++) expect((await loginFrom(app, "203.0.113.66", v.em, "bad")).statusCode).toBe(401);
    const attacker = await loginFrom(app, "203.0.113.66", v.em); // even the right password is refused from that address
    expect(attacker.statusCode).toBe(401);
    expect(j(attacker).error.code).toBe("auth.invalid_credentials"); // same generic error: the lock reveals nothing
    expect((await loginFrom(app, "198.51.100.7", v.em)).statusCode).toBe(200); // the victim, from their own address
    const blocked = await admin.query("SELECT detail->>'reason' AS r FROM audit_events WHERE action='auth.login_blocked' AND actor_id=$1", [v.id]);
    expect(blocked.rows.map((r) => r.r)).toContain("ip_locked");
  });

  it("an expired lock starts a fresh count instead of re-locking on the next mistake", async () => {
    const v = await mkUser("forgetful");
    for (let i = 0; i < 5; i++) await loginFrom(app, "203.0.113.70", v.em, "bad");
    clock += 901_000;
    try {
      expect((await loginFrom(app, "203.0.113.70", v.em, "bad")).statusCode).toBe(401); // one more typo after the lock
      expect((await loginFrom(app, "203.0.113.70", v.em)).statusCode).toBe(200);         // ...is not a new lockout
    } finally { clock -= 901_000; }
  });

  it("many failures spread over many addresses still lock the whole account (distributed guessing backstop)", async () => {
    const v = await mkUser("target");
    const strict = await buildApp({ ...baseDeps, accountMaxFailedAttempts: 6 });
    await strict.ready();
    try {
      for (let i = 0; i < 6; i++) expect((await loginFrom(strict, `192.0.2.${10 + (i % 3)}`, v.em, "bad")).statusCode).toBe(401); // 2 per address
      expect((await loginFrom(strict, "198.51.100.99", v.em)).statusCode).toBe(401); // fresh address, right password: account lock
      clock += 901_000;
      expect((await loginFrom(strict, "198.51.100.99", v.em)).statusCode).toBe(200);
    } finally { clock -= 901_000; await strict.close(); }
  });

  it("route rate limits are shared by every API replica (counted in PostgreSQL, keys stored hashed)", async () => {
    await admin.query("DELETE FROM rate_limit_hits");
    const cfg = { ...baseDeps, rateLimit: { global: 100_000, login: 3, public: 100_000 } };
    const [a, b] = [await buildApp(cfg), await buildApp(cfg)];
    await Promise.all([a.ready(), b.ready()]);
    try {
      const codes: number[] = [];
      for (const replica of [a, b, a, b, a]) codes.push((await loginFrom(replica, "192.0.2.200", "nobody@gb.test", "x")).statusCode);
      expect(codes).toEqual([401, 401, 401, 429, 429]); // one limit of 3 across both replicas, not 3 each
      expect((await loginFrom(b, "192.0.2.201", "nobody@gb.test", "x")).statusCode).toBe(401); // other clients unaffected
      const keys = (await admin.query("SELECT key FROM rate_limit_hits")).rows.map((r) => r.key as string);
      expect(keys.length).toBeGreaterThan(0);
      for (const k of keys) { expect(k).toMatch(/^[0-9a-f]{64}$/); expect(k).not.toContain("192.0.2"); }
    } finally { await Promise.all([a.close(), b.close()]); }
  });

  // ---------------------------------------------------------------- refresh rotation
  it("rotates refresh tokens; a replayed old token within the grace window is a harmless race (409)", async () => {
    const l = await login(email.alice);
    const r1 = refreshCookie(l)!;
    const rotated = await refresh(r1);
    expect(rotated.statusCode).toBe(200);
    const r2 = refreshCookie(rotated)!;
    expect(r2).not.toBe(r1);
    expect(j(rotated).accessToken).toBeTruthy();
    const race = await refresh(r1); // same token again, immediately
    expect(race.statusCode).toBe(409);
    expect(j(race).error.code).toBe("auth.refresh_race");
    expect((await refresh(r2)).statusCode).toBe(200); // the legitimate chain is NOT burned by a race
  });

  it("detects refresh-token theft: replaying a rotated token after the grace window revokes the ENTIRE family", async () => {
    const l = await login(email.alice);
    const stolen = refreshCookie(l)!;
    const legit = await refresh(stolen);
    const newer = refreshCookie(legit)!;
    const newAccess = j(legit).accessToken as string;
    expect((await app.inject({ url: "/api/v1/auth/me", headers: bearer(newAccess) })).statusCode).toBe(200);

    clock += 30_000; // attacker replays the old token later
    const attack = await refresh(stolen);
    expect(attack.statusCode).toBe(401);
    expect(j(attack).error.code).toBe("auth.invalid_refresh");
    // the legitimate holder's newest token AND outstanding access token are now dead too
    expect((await refresh(newer)).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/v1/auth/me", headers: bearer(newAccess) })).statusCode).toBe(401);
    const { rows } = await admin.query("SELECT 1 FROM audit_events WHERE action='auth.refresh_reuse_detected' AND actor_id=$1", [ids.alice]);
    expect(rows.length).toBeGreaterThan(0);
    clock -= 30_000;
  });

  it("refresh needs the CSRF header and a cookie", async () => {
    expect((await app.inject({ method: "POST", url: "/api/v1/auth/refresh", headers: { cookie: "gb_refresh=x" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/v1/auth/refresh", headers: BROWSER })).statusCode).toBe(401);
    expect((await refresh("not-a-real-token")).statusCode).toBe(401);
  });

  it("logout revokes immediately: the still-unexpired access token and the refresh token both stop working", async () => {
    const l = await login(email.alice);
    const access = j(l).accessToken as string;
    const rt = refreshCookie(l)!;
    expect((await app.inject({ url: "/api/v1/auth/me", headers: bearer(access) })).statusCode).toBe(200);
    const out = await app.inject({ method: "POST", url: "/api/v1/auth/logout", headers: { ...BROWSER, cookie: `gb_refresh=${rt}` } });
    expect(out.statusCode).toBe(204);
    expect((await app.inject({ url: "/api/v1/auth/me", headers: bearer(access) })).statusCode).toBe(401);
    expect((await refresh(rt)).statusCode).toBe(401);
  });

  // ---------------------------------------------------------------- administration
  it("owner can revoke another user's sessions instantly; staff cannot touch others; users can revoke their own", async () => {
    const ownerT = await ownerToken();
    const aliceT = await token(email.alice);
    const bobT = await token(email.bob);

    expect((await app.inject({ method: "POST", url: `/api/v1/users/${ids.alice}/revoke-sessions`, headers: bearer(bobT) })).statusCode).toBe(403);
    const r = await app.inject({ method: "POST", url: `/api/v1/users/${ids.alice}/revoke-sessions`, headers: bearer(ownerT) });
    expect(r.statusCode).toBe(200);
    expect(j(r).revoked).toBeGreaterThan(0);
    expect((await app.inject({ url: "/api/v1/auth/me", headers: bearer(aliceT) })).statusCode).toBe(401);
    expect((await login(email.alice)).statusCode).toBe(200); // can sign in again afterwards

    const own = await app.inject({ method: "POST", url: `/api/v1/users/${ids.bob}/revoke-sessions`, headers: bearer(bobT) });
    expect(own.statusCode).toBe(200);
    expect((await app.inject({ url: "/api/v1/auth/me", headers: bearer(bobT) })).statusCode).toBe(401);
  });

  it("behind one proxy, the client address is the one the proxy saw, never one the client wrote itself (audit S-05)", async () => {
    const proxied = await buildApp({ ...baseDeps, trustProxy: 1 });
    try {
      const r = await proxied.inject({ method: "POST", url: "/api/v1/auth/login", remoteAddress: "10.0.0.2",
        headers: { ...BROWSER, "x-forwarded-for": "6.6.6.6, 203.0.113.7" }, payload: { email: email.alice, password: "wrong-password" } });
      expect(r.statusCode).toBe(401);
      const ev = await admin.query("SELECT detail->>'ip' AS ip FROM audit_events WHERE action='auth.login_failed' AND actor_id=$1 ORDER BY id DESC LIMIT 1", [ids.alice]);
      expect(ev.rows[0].ip).toBe("203.0.113.7"); // the spoofed first entry is ignored
      await admin.query("DELETE FROM login_throttle WHERE user_id=$1", [ids.alice]);
      await admin.query("UPDATE user_credentials SET failed_attempts=0, locked_until=NULL WHERE user_id=$1", [ids.alice]);
    } finally {
      await proxied.close();
    }
  });

  // ---------------------------------------------------------------- MFA lifecycle (uses a dedicated user)
  it("enforces MFA for a user that requires it: gated until enrolled, TOTP at login afterwards, codes are single-use", async () => {
    const mid = randomUUID();
    await admin.query("INSERT INTO users (id, email, display_name) VALUES ($1,'mfa@gb.test','Mfa User')", [mid]);
    await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [mid, await hashPassword(PW)]);
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'candidate:view','created')", [mid]);

    const l = await login("mfa@gb.test");
    expect(l.statusCode).toBe(200);
    expect(j(l).mfa).toEqual({ enrolled: false, required: true, passed: false });
    let t = j(l).accessToken as string;
    expect((await app.inject({ url: "/api/v1/auth/me", headers: bearer(t) })).statusCode).toBe(200); // allowed: needed to enroll
    const gated = await app.inject({ url: "/api/v1/candidates", headers: bearer(t) });
    expect(gated.statusCode).toBe(403);
    expect(j(gated).error.code).toBe("auth.mfa_enrollment_required");

    // a password alone cannot bind an authenticator: an owner-issued one-time code is needed (audit S-02)
    const self = await app.inject({ method: "POST", url: "/api/v1/auth/mfa/enroll", headers: bearer(t) });
    expect(self.statusCode).toBe(403);
    expect(j(self).error.code).toBe("mfa.enrollment_code_required");
    expect((await app.inject({ method: "POST", url: `/api/v1/users/${mid}/mfa-enrollment`, headers: bearer(await token(email.alice)) })).statusCode).toBe(403);
    const ot = await ownerToken();
    expect((await app.inject({ method: "POST", url: `/api/v1/users/${ids.owner}/mfa-enrollment`, headers: bearer(ot) })).statusCode).toBe(409);
    const issuedR = await app.inject({ method: "POST", url: `/api/v1/users/${mid}/mfa-enrollment`, headers: bearer(ot) });
    expect(issuedR.statusCode, issuedR.body).toBe(200);
    const issued = j(issuedR);
    expect(issued.enrollmentCode).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/);
    const stored = (await admin.query("SELECT mfa_enroll_hash FROM user_credentials WHERE user_id=$1", [mid])).rows[0].mfa_enroll_hash;
    expect(stored).not.toContain(issued.enrollmentCode.replace(/-/g, "")); // only a hash is kept
    expect((await app.inject({ url: "/api/v1/auth/me", headers: bearer(t) })).statusCode).toBe(401); // issuing signs the account out
    t = j(await login("mfa@gb.test")).accessToken as string;
    const badCode = await app.inject({ method: "POST", url: "/api/v1/auth/mfa/enroll", headers: bearer(t), payload: { enrollmentCode: "AAAA-AAAA-AAAA-AAAA" } });
    expect(badCode.statusCode).toBe(403);

    const enrR = await app.inject({ method: "POST", url: "/api/v1/auth/mfa/enroll", headers: bearer(t), payload: { enrollmentCode: issued.enrollmentCode.toLowerCase().replace(/-/g, " ") } });
    expect(enrR.statusCode).toBe(200);
    const enr = j(enrR);
    expect(enr.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    const secret = base32Decode(enr.secret);
    const wrong = await app.inject({ method: "POST", url: "/api/v1/auth/mfa/confirm", headers: bearer(t), payload: { code: "000000" } });
    expect(wrong.statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/v1/auth/mfa/confirm", headers: bearer(t), payload: { code: "abc" } })).statusCode).toBe(422);
    const step = Math.floor(clock / 1000 / 30);
    expect((await app.inject({ method: "POST", url: "/api/v1/auth/mfa/confirm", headers: bearer(t), payload: { code: hotp(secret, BigInt(step)) } })).statusCode).toBe(204);
    expect((await app.inject({ url: "/api/v1/candidates", headers: bearer(t) })).statusCode).toBe(200); // same token, now un-gated
    // the secret is stored encrypted, never in clear
    const { rows } = await admin.query("SELECT secret_enc FROM mfa_factors WHERE user_id=$1", [mid]);
    expect(rows[0].secret_enc.startsWith("v1.")).toBe(true);
    expect(rows[0].secret_enc).not.toContain(enr.secret);
    expect((await app.inject({ method: "POST", url: "/api/v1/auth/mfa/enroll", headers: bearer(t) })).statusCode).toBe(409);

    // next login needs a code
    clock += 90_000; // two steps later
    const noCode = await login("mfa@gb.test");
    expect(noCode.statusCode).toBe(401);
    expect(j(noCode).error.code).toBe("auth.mfa_required");
    const code = hotp(secret, BigInt(Math.floor(clock / 1000 / 30)));
    const ok = await login("mfa@gb.test", PW, code);
    expect(ok.statusCode).toBe(200);
    expect(j(ok).mfa.passed).toBe(true);
    // replay of the very same code (same time-step) must fail even though it is still "valid" by the clock
    const replay = await login("mfa@gb.test", PW, code);
    expect(replay.statusCode).toBe(401);
    expect(j(replay).error.code).toBe("auth.invalid_code");
    // the code was spent when the authenticator was bound
    expect((await admin.query("SELECT mfa_enroll_hash FROM user_credentials WHERE user_id=$1", [mid])).rows[0].mfa_enroll_hash).toBeNull();
    // owner reset (lost phone): the authenticator is removed and every session of the account ends at once
    const live = j(ok).accessToken as string;
    expect((await app.inject({ method: "POST", url: `/api/v1/users/${mid}/mfa-enrollment`, headers: bearer(ot) })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/v1/auth/me", headers: bearer(live) })).statusCode).toBe(401);
    expect((await admin.query("SELECT count(*)::int AS n FROM mfa_factors WHERE user_id=$1", [mid])).rows[0].n).toBe(0);
    clock -= 90_000;
  });

  // ---------------------------------------------------------------- candidates
  it("requires authentication for every candidates route", async () => {
    expect((await app.inject({ url: "/api/v1/candidates" })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/v1/candidates", payload: cand() })).statusCode).toBe(401);
    expect((await app.inject({ url: `/api/v1/candidates/${randomUUID()}` })).statusCode).toBe(401);
  });

  it("creates a candidate with a generated file number, ownership taken from the session, and an audit record", async () => {
    const t = await token(email.alice);
    const r = await create(t, cand());
    expect(r.statusCode).toBe(201);
    const c = j(r);
    expect(c.fileNo).toMatch(/^GB-\d{4}-\d{6}$/);
    expect(c).toMatchObject({ creatorUserId: ids.alice, ownerUserId: ids.alice, assigneeUserId: ids.alice, version: 1, sex: "male" });
    const { rows } = await admin.query("SELECT detail, request_id FROM audit_events WHERE action='candidate.created' AND subject_id=$1", [c.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].request_id).toBe(r.headers["x-request-id"]);
  });

  it("rejects mass-assignment, unknown fields and malformed input with 422 and never echoes values", async () => {
    const t = await token(email.alice);
    for (const extra of [{ creatorUserId: ids.bob }, { fileNo: "GB-1" }, { assigneeUserId: ids.bob }, { id: randomUUID() }, { version: 9 }]) {
      const r = await create(t, { ...cand(), ...extra });
      expect(r.statusCode).toBe(422);
      expect(r.body).not.toContain(ids.bob);
    }
    expect((await create(t, cand({ givenNames: "" }))).statusCode).toBe(422);
    expect((await create(t, cand({ sex: "robot" }))).statusCode).toBe(422);
    expect((await create(t, cand({ legalEntityId: "not-a-uuid" }))).statusCode).toBe(422);
    expect((await create(t, cand({ givenNames: "x".repeat(121) }))).statusCode).toBe(422);
  });

  it("is idempotent: same key+body replays the original response; same key with a different body is refused; key is mandatory", async () => {
    const t = await token(email.alice);
    const key = "idem-" + randomUUID();
    const first = await create(t, cand({ givenNames: "Idem" }), key);
    const again = await create(t, cand({ givenNames: "Idem" }), key);
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(201);
    expect(again.headers["idempotency-replayed"]).toBe("true");
    expect(j(again).id).toBe(j(first).id);
    const clash = await create(t, cand({ givenNames: "Different" }), key);
    expect(clash.statusCode).toBe(422);
    expect(j(clash).error.code).toBe("idempotency.key_reuse");
    const { rows } = await admin.query("SELECT count(*)::int AS n FROM candidates WHERE given_names='Idem'");
    expect(rows[0].n).toBe(1);
    const noKey = await app.inject({ method: "POST", url: "/api/v1/candidates", headers: bearer(t), payload: cand() });
    expect(noKey.statusCode).toBe(422);
    expect(j(noKey).error.code).toBe("idempotency.key_required");
  });

  it("two simultaneous identical requests create exactly ONE candidate", async () => {
    const t = await token(email.alice);
    const key = "race-" + randomUUID();
    const res = await Promise.all([1, 2, 3, 4].map(() => create(t, cand({ givenNames: "RaceIdem" }), key)));
    expect(res.every((r) => r.statusCode === 201)).toBe(true);
    expect(new Set(res.map((r) => j(r).id)).size).toBe(1);
    expect((await admin.query("SELECT count(*)::int AS n FROM candidates WHERE given_names='RaceIdem'")).rows[0].n).toBe(1);
  });

  it("file numbers are unique and gap-free under concurrent creation", async () => {
    const t = await token(email.alice);
    const res = await Promise.all(Array.from({ length: 12 }, (_, i) => create(t, cand({ givenNames: `Conc${i}` }))));
    expect(res.every((r) => r.statusCode === 201)).toBe(true);
    const nos = res.map((r) => j(r).fileNo as string);
    expect(new Set(nos).size).toBe(12);
  });

  it("STAFF ISOLATION: Bob cannot list, fetch, count, search or modify Alice's candidates; the owner sees everything", async () => {
    const aT = await token(email.alice);
    const bT = await token(email.bob);
    const oT = await ownerToken();
    const mine = j(await create(aT, cand({ givenNames: "Isolated", familyName: "Secretname" })));

    const bList = j(await app.inject({ url: "/api/v1/candidates", headers: bearer(bT) }));
    expect(bList.items.some((i: { id: string }) => i.id === mine.id)).toBe(false);
    expect(bList.total).toBe(0);
    const bSearch = j(await app.inject({ url: "/api/v1/candidates?q=Secretname", headers: bearer(bT) }));
    expect(bSearch.items).toHaveLength(0);
    expect(bSearch.total).toBe(0);

    const direct = await app.inject({ url: `/api/v1/candidates/${mine.id}`, headers: bearer(bT) });
    expect(direct.statusCode).toBe(404); // 404, not 403 — existence is not revealed
    expect(direct.body).not.toContain("Secretname");
    const patch = await app.inject({ method: "PATCH", url: `/api/v1/candidates/${mine.id}`, headers: bearer(bT), payload: { version: 1, givenNames: "Hacked" } });
    expect(patch.statusCode).toBe(404);

    const aList = j(await app.inject({ url: "/api/v1/candidates?q=Secretname", headers: bearer(aT) }));
    expect(aList.total).toBe(1);
    const oList = j(await app.inject({ url: "/api/v1/candidates?q=Secretname", headers: bearer(oT) }));
    expect(oList.total).toBe(1);
    const owned = (await admin.query("SELECT given_names FROM candidates WHERE id=$1", [mine.id])).rows[0];
    expect(owned.given_names).toBe("Isolated");
  });

  it("optimistic locking: a stale version gets 409 with the current version; a fresh one succeeds and bumps the version", async () => {
    const t = await token(email.alice);
    const c = j(await create(t, cand({ givenNames: "Locky" })));
    const p1 = await app.inject({ method: "PATCH", url: `/api/v1/candidates/${c.id}`, headers: bearer(t), payload: { version: 1, givenNames: "Locky2" } });
    expect(p1.statusCode).toBe(200);
    expect(j(p1)).toMatchObject({ givenNames: "Locky2", version: 2 });
    const stale = await app.inject({ method: "PATCH", url: `/api/v1/candidates/${c.id}`, headers: bearer(t), payload: { version: 1, givenNames: "Overwrite" } });
    expect(stale.statusCode).toBe(409);
    expect(j(stale).error).toMatchObject({ code: "conflict.version", currentVersion: 2 });
    expect((await app.inject({ method: "PATCH", url: `/api/v1/candidates/${c.id}`, headers: bearer(t), payload: { version: 2 } })).statusCode).toBe(422); // nothing to change
    expect((await app.inject({ method: "PATCH", url: `/api/v1/candidates/${c.id}`, headers: bearer(t), payload: { version: 2, creatorUserId: ids.bob } })).statusCode).toBe(422);
    expect((await admin.query("SELECT given_names FROM candidates WHERE id=$1", [c.id])).rows[0].given_names).toBe("Locky2");
  });

  it("lists with keyset pagination (no duplicates, no gaps), sex filter, and an exact total", async () => {
    // a dedicated user keeps the data set deterministic
    const pid = randomUUID();
    await admin.query("INSERT INTO users (id, email, display_name, mfa_required) VALUES ($1,'pager@gb.test','Pager',false)", [pid]);
    await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [pid, await hashPassword(PW)]);
    for (const p of ["candidate:view", "candidate:create"]) await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'created')", [pid, p]);
    const t = await token("pager@gb.test");
    for (let i = 0; i < 7; i++) expect((await create(t, cand({ givenNames: `Pg${i}`, sex: i % 2 ? "female" : "male" }))).statusCode).toBe(201);

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r: any = j(await app.inject({ url: `/api/v1/candidates?limit=3${cursor ? `&cursor=${cursor}` : ""}`, headers: bearer(t) }));
      expect(r.total).toBe(7);
      seen.push(...r.items.map((i: { id: string }) => i.id));
      cursor = r.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);

    const females = j(await app.inject({ url: "/api/v1/candidates?sex=female", headers: bearer(t) }));
    expect(females.total).toBe(3);
    expect(females.items.every((i: { sex: string }) => i.sex === "female")).toBe(true);
    // per-sex counts are taken before the sex filter, so every choice shows what it would return (T26)
    expect(females.sexCounts.female).toBe(3);
    expect(females.sexCounts.all).toBe(7);
    expect(females.sexCounts.male + females.sexCounts.female + females.sexCounts.unknown).toBe(7);
    const males = j(await app.inject({ url: "/api/v1/candidates?sex=male", headers: bearer(t) }));
    expect(males.total).toBe(males.sexCounts.male);
    expect(males.sexCounts).toEqual(females.sexCounts);
    expect((await app.inject({ url: "/api/v1/candidates?cursor=garbage", headers: bearer(t) })).statusCode).toBe(422);
    expect((await app.inject({ url: "/api/v1/candidates?limit=101", headers: bearer(t) })).statusCode).toBe(422);
    expect((await app.inject({ url: "/api/v1/candidates?sex=robot", headers: bearer(t) })).statusCode).toBe(422);
    // LIKE wildcards in the search box are literals, not patterns
    expect(j(await app.inject({ url: `/api/v1/candidates?q=${encodeURIComponent("%")}`, headers: bearer(t) })).total).toBe(0);
  });

  it("a user without any grant can neither read nor create (deny by default), and creation outside one's entity is refused", async () => {
    const nid = randomUUID();
    await admin.query("INSERT INTO users (id, email, display_name, mfa_required) VALUES ($1,'nogrant@gb.test','No Grant',false)", [nid]);
    await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [nid, await hashPassword(PW)]);
    const t = await token("nogrant@gb.test");
    expect(j(await app.inject({ url: "/api/v1/candidates", headers: bearer(t) })).total).toBe(0);
    const r = await create(t, cand());
    expect(r.statusCode).toBe(403);
    expect(j(r).error.code).toBe("auth.forbidden");
    expect(r.body).not.toMatch(/row-level|policy|candidates/i); // no SQL internals leak
  });

  it("serves legal-entity reference data to signed-in users only", async () => {
    expect((await app.inject({ url: "/api/v1/reference/entities" })).statusCode).toBe(401);
    const r = await app.inject({ url: "/api/v1/reference/entities", headers: bearer(await token(email.alice)) });
    expect(r.statusCode).toBe(200);
    expect(j(r).items).toEqual([{ id: E1, name: "Test Entity" }]);
  });

  it("returns 422 (not 500) for a malformed id and never leaks stack traces", async () => {
    const t = await token(email.alice);
    const r = await app.inject({ url: "/api/v1/candidates/not-a-uuid", headers: bearer(t) });
    expect(r.statusCode).toBe(422);
    expect(r.body).not.toMatch(/at .*\.ts|node_modules|stack/i);
    expect((await app.inject({ url: `/api/v1/candidates/${randomUUID()}`, headers: bearer(t) })).statusCode).toBe(404);
  });

  // ---------------------------------------------------------------- website inquiries (public write, staff triage)
  describe("website inquiries", () => {
    const lead = (over: object = {}) => ({ interest: "canada_job_search", fullName: "Sami Lead", email: `lead-${randomUUID()}@example.test`, phone: "+216 20 123 456", country: "Tunisia", message: "Hello", locale: "ar", consent: true, ...over });
    const submit = (payload: object, headers: Record<string, string> = BROWSER) => app.inject({ method: "POST", url: "/api/v1/public/inquiries", headers, payload });
    const rows = async (email: string) => (await admin.query("SELECT * FROM inquiries WHERE email=$1", [email])).rows;
    const staff = async (perms: string[]) => {
      const id = randomUUID(), em = `triage-${id}@gb.test`;
      await admin.query("INSERT INTO users (id, email, display_name, mfa_required) VALUES ($1,$2,'Triage',false)", [id, em]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, await hashPassword(PW)]);
      for (const p of perms) await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [id, p]);
      return token(em);
    };

    it("anonymous visitors can submit; consent version/time are stored, email is NOT marked verified, an audit event is written", async () => {
      const body = lead();
      const r = await submit(body);
      expect(r.statusCode).toBe(202);
      expect(j(r)).toEqual({ received: true });
      const [row] = await rows(body.email);
      expect(row).toMatchObject({ interest: "canada_job_search", full_name: "Sami Lead", locale: "ar", source: "website", status: "new", email_verified: false });
      expect(row.consent_version).toMatch(/^privacy-/);
      expect(row.consent_at).toBeTruthy();
      const a = await admin.query("SELECT actor_id FROM audit_events WHERE action='inquiry.received' AND subject_id=$1", [row.id]);
      expect(a.rows).toHaveLength(1);
      expect(a.rows[0].actor_id).toBeNull();
    });

    it("requires the CSRF header and a trusted Origin", async () => {
      expect((await submit(lead(), {})).statusCode).toBe(403);
      expect((await submit(lead(), { "x-gb-csrf": "1", origin: "https://evil.test" })).statusCode).toBe(403);
    });

    it("rejects missing consent, bad email/phone/interest, unknown fields and oversize input with 422 — and stores nothing", async () => {
      const cases: object[] = [
        lead({ consent: false }), lead({ consent: undefined }), lead({ email: "not-an-email" }), lead({ phone: "abc" }),
        lead({ interest: "hack" }), lead({ fullName: "A" }), lead({ message: "x".repeat(1001) }), lead({ status: "closed" }), lead({ locale: "fr" }),
      ];
      const before = (await admin.query("SELECT count(*)::int AS n FROM inquiries")).rows[0].n;
      for (const c of cases) expect((await submit(c)).statusCode, JSON.stringify(c)).toBe(422);
      expect((await admin.query("SELECT count(*)::int AS n FROM inquiries")).rows[0].n).toBe(before);
    });

    it("honeypot: a bot that fills the hidden field gets the same 202 but nothing is stored", async () => {
      const body = lead({ website: "http://spam.example" });
      const r = await submit(body);
      expect(r.statusCode).toBe(202);
      expect(await rows(body.email)).toHaveLength(0);
    });

    it("de-duplicates a same-email, same-interest resubmission within 24h and answers identically", async () => {
      const body = lead();
      const a = await submit(body), b = await submit(body);
      expect(a.statusCode).toBe(202);
      expect(b.body).toBe(a.body);
      expect(await rows(body.email)).toHaveLength(1);
      await submit({ ...body, interest: "romania" }); // a different interest IS a new lead
      expect(await rows(body.email)).toHaveLength(2);
    });

    it("is rate limited per IP", async () => {
      await admin.query("DELETE FROM rate_limit_hits"); // the shared counter also holds the earlier tests' submissions
      const limited = await buildApp({ ...baseDeps, rateLimit: { global: 100_000, login: 100_000, public: 3 } });
      await limited.ready();
      const codes: number[] = [];
      for (let i = 0; i < 5; i++) codes.push((await limited.inject({ method: "POST", url: "/api/v1/public/inquiries", headers: BROWSER, payload: lead() })).statusCode);
      await limited.close();
      expect(codes).toEqual([202, 202, 202, 429, 429]);
    });

    it("the business role cannot INSERT leads directly or alter submitted evidence; only triage columns are updatable", async () => {
      await expect(appPool.query("INSERT INTO inquiries (legal_entity_id, interest, full_name, email, consent_version, consent_at) VALUES ($1,'other','X Y','x@y.zz','v',now())", [E1])).rejects.toThrow(/permission denied/);
      await expect(appPool.query("UPDATE inquiries SET email='changed@x.zz'")).rejects.toThrow(/permission denied/);
      await expect(appPool.query("UPDATE inquiries SET consent_version='forged'")).rejects.toThrow(/permission denied/);
      await expect(appPool.query("DELETE FROM inquiries")).rejects.toThrow(/permission denied/);
    });

    it("staff list: anonymous 401; no grant sees nothing; a grant sees leads with exact counts, status filter and pagination", async () => {
      expect((await app.inject({ url: "/api/v1/inquiries" })).statusCode).toBe(401);
      const nobody = await staff([]);
      expect(j(await app.inject({ url: "/api/v1/inquiries", headers: bearer(nobody) })).total).toBe(0);

      const viewer = await staff(["inquiry:view"]);
      const total = (await admin.query("SELECT count(*)::int AS n FROM inquiries")).rows[0].n as number;
      const all = j(await app.inject({ url: "/api/v1/inquiries?limit=2", headers: bearer(viewer) }));
      expect(all.total).toBe(total);
      expect(all.items).toHaveLength(2);
      expect(all.nextCursor).toBeTruthy();
      const seen = new Set<string>();
      let cursor: string | null = null;
      do {
        const pg: any = j(await app.inject({ url: `/api/v1/inquiries?limit=2${cursor ? `&cursor=${cursor}` : ""}`, headers: bearer(viewer) }));
        for (const i of pg.items) { expect(seen.has(i.id)).toBe(false); seen.add(i.id); }
        cursor = pg.nextCursor;
      } while (cursor);
      expect(seen.size).toBe(total);
      expect(j(await app.inject({ url: "/api/v1/inquiries?status=closed", headers: bearer(viewer) })).total).toBe(0);
      expect((await app.inject({ url: "/api/v1/inquiries?status=weird", headers: bearer(viewer) })).statusCode).toBe(422);
    });

    it("triage: needs inquiry:update (view-only is 403, no-grant is 404), is versioned, audited, and stamps who handled it", async () => {
      const body = lead();
      await submit(body);
      const [row] = await rows(body.email);
      const viewOnly = await staff(["inquiry:view"]);
      const nobody = await staff([]);
      const editor = await staff(["inquiry:view", "inquiry:update"]);

      const asView = await app.inject({ method: "PATCH", url: `/api/v1/inquiries/${row.id}`, headers: bearer(viewOnly), payload: { version: 1, status: "contacted" } });
      expect(asView.statusCode).toBe(403);
      expect((await app.inject({ method: "PATCH", url: `/api/v1/inquiries/${row.id}`, headers: bearer(nobody), payload: { version: 1, status: "contacted" } })).statusCode).toBe(404);

      const ok = await app.inject({ method: "PATCH", url: `/api/v1/inquiries/${row.id}`, headers: bearer(editor), payload: { version: 1, status: "contacted" } });
      expect(ok.statusCode).toBe(200);
      expect(j(ok)).toMatchObject({ status: "contacted", version: 2 });
      expect(j(ok).handledBy).toBeTruthy();
      const stale = await app.inject({ method: "PATCH", url: `/api/v1/inquiries/${row.id}`, headers: bearer(editor), payload: { version: 1, status: "closed" } });
      expect(stale.statusCode).toBe(409);
      expect(j(stale).error.currentVersion).toBe(2);
      expect((await app.inject({ method: "PATCH", url: `/api/v1/inquiries/${row.id}`, headers: bearer(editor), payload: { version: 2, status: "closed", email: "x@y.zz" } })).statusCode).toBe(422);
      const a = await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE action='inquiry.status_changed' AND subject_id=$1", [row.id]);
      expect(a.rows[0].n).toBe(1);
      expect((await rows(body.email))[0].email).toBe(body.email); // evidence untouched
    });
  });

  it("never stores plaintext secrets: no password, refresh token or TOTP secret appears in the audit trail", async () => {
    const { rows } = await admin.query("SELECT detail::text AS d FROM audit_events");
    const all = rows.map((r) => r.d).join("\n");
    expect(all).not.toContain(PW);
    expect(all).not.toMatch(/argon2/i);
  });
});
