import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { SignJWT, jwtVerify, type CryptoKey, type KeyObject } from "jose";
import { HttpError, unauthorized } from "./errors";
import {
  base32Decode, base32Encode, decrypt, dummyHash, encrypt, hashPassword, otpauthUri, randomToken, sha256Hex, verifyPassword, verifyTotp,
} from "./security";
import { randomBytes, timingSafeEqual } from "node:crypto";

type Key = CryptoKey | KeyObject;

export type AuthDeps = Readonly<{
  authPool: Pool; // connects as gb_auth — the only role that can read credentials / sessions / MFA secrets
  jwt: { privateKey: Key; publicKey: Key };
  mfaKey: Buffer; // 32 bytes, from the secret store
  now: () => Date;
  accessTtlSec: number;
  refreshIdleSec: number;
  refreshAbsoluteSec: number;
  /** Failures from ONE client IP before that (account, IP) pair is locked. */
  maxFailedAttempts: number;
  /** Failures from ALL IPs together before the whole account is locked: a backstop against distributed guessing,
   *  set high so that nobody can lock a colleague out just by knowing their e-mail. */
  accountMaxFailedAttempts: number;
  lockoutSec: number;
}>;

export const JWT_ISSUER = "globe-bridge";
export const JWT_AUDIENCE = "gb-api";
/** Concurrent tabs may present the same refresh token within this window; that is a race, not theft. */
export const REFRESH_REUSE_GRACE_MS = 10_000;

export type AuthContext = Readonly<{
  userId: string;
  sessionId: string;
  familyId: string;
  email: string;
  displayName: string;
  isOwner: boolean;
  mfaRequired: boolean;
  mfaPassed: boolean;
}>;

type Tokens = { accessToken: string; expiresIn: number; refreshToken: string; refreshMaxAgeSec: number };

/** An owner-issued enrolment code is valid for 24 hours. */
export const ENROLLMENT_CODE_TTL_SEC = 24 * 3600;
/** 16 base32 characters = 80 random bits: not guessable, short enough to read out over the phone. */
const newEnrollmentCode = () => base32Encode(randomBytes(10));
const formatEnrollmentCode = (c: string) => c.match(/.{1,4}/g)!.join("-");
export const normalizeEnrollmentCode = (c: string) => c.toUpperCase().replace(/[^A-Z2-7]/g, "");

const invalid = () => new HttpError(401, "auth.invalid_credentials", "Email or password is incorrect.");

async function tx<T>(pool: Pool, fn: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const r = await fn(db);
    await db.query("COMMIT");
    return r;
  } catch (e) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    db.release();
  }
}

export class AuthService {
  constructor(private readonly d: AuthDeps) {}

  private async audit(db: Pool | PoolClient, action: string, actorId: string | null, detail: Record<string, unknown> = {}, subjectId: string | null = null) {
    await db.query(
      "INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail) VALUES ($1,$2,'user',$3,$4)",
      [actorId, action, subjectId ?? actorId, JSON.stringify(detail)],
    );
  }

  private async mintAccess(userId: string, sessionId: string, tokenVersion: number, mfaPassed: boolean): Promise<{ token: string; expiresIn: number }> {
    const token = await new SignJWT({ sid: sessionId, tv: tokenVersion, amr: mfaPassed ? ["pwd", "otp"] : ["pwd"] })
      .setProtectedHeader({ alg: "EdDSA", typ: "JWT" })
      .setIssuer(JWT_ISSUER).setAudience(JWT_AUDIENCE).setSubject(userId).setJti(randomUUID())
      .setIssuedAt(Math.floor(this.d.now().getTime() / 1000))
      .setExpirationTime(Math.floor(this.d.now().getTime() / 1000) + this.d.accessTtlSec)
      .sign(this.d.jwt.privateKey);
    return { token, expiresIn: this.d.accessTtlSec };
  }

  private async openSession(db: PoolClient, p: { userId: string; familyId: string; mfaPassed: boolean; tokenVersion: number; ip: string | null; ua: string | null; absoluteExpiresAt?: Date }): Promise<Tokens> {
    const now = this.d.now();
    const absolute = p.absoluteExpiresAt ?? new Date(now.getTime() + this.d.refreshAbsoluteSec * 1000);
    const idle = new Date(Math.min(absolute.getTime(), now.getTime() + this.d.refreshIdleSec * 1000));
    const refresh = randomToken();
    const row = await db.query(
      `INSERT INTO sessions (family_id, user_id, refresh_hash, mfa_passed, expires_at, absolute_expires_at, ip, user_agent)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [p.familyId, p.userId, sha256Hex(refresh), p.mfaPassed, idle, absolute, p.ip, p.ua?.slice(0, 300) ?? null],
    );
    const access = await this.mintAccess(p.userId, row.rows[0].id, p.tokenVersion, p.mfaPassed);
    return { accessToken: access.token, expiresIn: access.expiresIn, refreshToken: refresh, refreshMaxAgeSec: Math.floor((idle.getTime() - now.getTime()) / 1000) };
  }

  // ------------------------------------------------------------------ login
  async login(i: { email: string; password: string; totp?: string | undefined; ip: string | null; ua: string | null }) {
    const { authPool: pool } = this.d;
    const now = this.d.now();
    const { rows } = await pool.query(
      `SELECT u.id, u.email, u.display_name, u.is_owner, u.status, u.token_version, u.mfa_required,
              c.password_hash, c.locked_until
         FROM users u JOIN user_credentials c ON c.user_id = u.id WHERE u.email = $1`,
      [i.email],
    );
    const u = rows[0];

    // Throttling is per (account, client IP): failures from one address lock only that address out of this account.
    const ipKey = i.ip ?? "";
    const pairLock = u
      ? (await pool.query("SELECT locked_until FROM login_throttle WHERE user_id=$1 AND ip=$2", [u.id, ipKey])).rows[0]?.locked_until
      : null;
    const blocked = !u ? null
      : u.status !== "active" ? "disabled"
      : u.locked_until && new Date(u.locked_until) > now ? "account_locked"
      : pairLock && new Date(pairLock) > now ? "ip_locked"
      : null;

    // Unknown, disabled or locked accounts all cost one Argon2 verification and return the SAME error.
    if (!u || blocked) {
      await verifyPassword(await dummyHash(), i.password);
      if (u) await this.audit(pool, "auth.login_blocked", u.id, { reason: blocked, ip: i.ip });
      throw invalid();
    }

    const factor = (await pool.query("SELECT id, secret_enc FROM mfa_factors WHERE user_id=$1 AND kind='totp' AND confirmed_at IS NOT NULL", [u.id])).rows[0];
    const passwordOk = await verifyPassword(u.password_hash, i.password);

    let mfaPassed = false;
    let failure: string | null = null;
    if (!passwordOk) failure = "password";
    else if (factor) {
      if (!i.totp) throw new HttpError(401, "auth.mfa_required", "A verification code is required.");
      const step = verifyTotp(base32Decode(decrypt(this.d.mfaKey, factor.secret_enc)), i.totp, now.getTime());
      if (step === null) failure = "totp";
      else {
        // A time-step is single-use: a captured code cannot be replayed (atomic compare-and-set).
        const r = await pool.query("UPDATE mfa_factors SET last_used_step=$2 WHERE id=$1 AND (last_used_step IS NULL OR last_used_step < $2)", [factor.id, step]);
        if (r.rowCount === 0) failure = "totp_replay";
        else mfaPassed = true;
      }
    }

    if (failure) {
      const until = new Date(now.getTime() + this.d.lockoutSec * 1000);
      // Once a lock has expired the count starts again at 1, instead of re-locking on the very next mistake.
      const pair = await pool.query(
        `INSERT INTO login_throttle AS t (user_id, ip, failures, locked_until, updated_at)
         VALUES ($1, $2, 1, CASE WHEN 1 >= $3 THEN $4::timestamptz END, $5)
         ON CONFLICT (user_id, ip) DO UPDATE SET
           failures     = CASE WHEN t.locked_until <= $5 THEN 1 ELSE t.failures + 1 END,
           locked_until = CASE WHEN (CASE WHEN t.locked_until <= $5 THEN 1 ELSE t.failures + 1 END) >= $3 THEN $4::timestamptz END,
           updated_at   = $5
         RETURNING failures`,
        [u.id, ipKey, this.d.maxFailedAttempts, until, now],
      );
      const acct = await pool.query(
        `UPDATE user_credentials SET
           failed_attempts = CASE WHEN locked_until <= $4 THEN 1 ELSE failed_attempts + 1 END,
           locked_until    = CASE WHEN (CASE WHEN locked_until <= $4 THEN 1 ELSE failed_attempts + 1 END) >= $2 THEN $3::timestamptz END
          WHERE user_id = $1 RETURNING failed_attempts`,
        [u.id, this.d.accountMaxFailedAttempts, until, now],
      );
      await this.audit(pool, "auth.login_failed", u.id, {
        factor: failure, attempts: pair.rows[0].failures, accountAttempts: acct.rows[0].failed_attempts, ip: i.ip,
      });
      throw failure === "password" ? invalid() : new HttpError(401, "auth.invalid_code", "The verification code is incorrect.");
    }

    const out = await tx(pool, async (db) => {
      await db.query("UPDATE user_credentials SET failed_attempts=0, locked_until=NULL WHERE user_id=$1", [u.id]);
      await db.query("DELETE FROM login_throttle WHERE user_id=$1 AND ip=$2", [u.id, ipKey]);
      const tokens = await this.openSession(db, { userId: u.id, familyId: randomUUID(), mfaPassed, tokenVersion: u.token_version, ip: i.ip, ua: i.ua });
      await this.audit(db, "auth.login", u.id, { ip: i.ip, mfa: mfaPassed });
      return tokens;
    });
    return {
      ...out,
      user: { id: u.id, email: u.email, displayName: u.display_name, isOwner: u.is_owner },
      mfa: { enrolled: Boolean(factor), required: u.mfa_required, passed: mfaPassed },
    };
  }

  // ------------------------------------------------------------------ refresh (rotation + reuse detection)
  async refresh(i: { refreshToken: string; ip: string | null; ua: string | null }) {
    const { authPool: pool } = this.d;
    const now = this.d.now();
    const h = sha256Hex(i.refreshToken);
    return tx(pool, async (db) => {
      // Atomic claim: exactly one caller can consume a given refresh token.
      const claimed = await db.query(
        `UPDATE sessions SET used_at = $2
          WHERE refresh_hash = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2 AND absolute_expires_at > $2
        RETURNING id, family_id, user_id, mfa_passed, absolute_expires_at`,
        [h, now],
      );
      const s = claimed.rows[0];
      if (!s) {
        const prior = (await db.query("SELECT family_id, user_id, used_at, revoked_at FROM sessions WHERE refresh_hash=$1", [h])).rows[0];
        if (prior?.used_at && !prior.revoked_at) {
          if (now.getTime() - new Date(prior.used_at).getTime() <= REFRESH_REUSE_GRACE_MS) {
            throw new HttpError(409, "auth.refresh_race", "Another request is refreshing this session; retry.");
          }
          // Reuse of an already-rotated token after the grace window = stolen token. Burn the whole family.
          await db.query("UPDATE sessions SET revoked_at=$2, revoke_reason='refresh_reuse' WHERE family_id=$1 AND revoked_at IS NULL", [prior.family_id, now]);
          await this.audit(db, "auth.refresh_reuse_detected", prior.user_id, { family: prior.family_id, ip: i.ip });
          await db.query("COMMIT"); // persist the revocation even though we are about to reject the request
          await db.query("BEGIN");
        }
        throw unauthorized("auth.invalid_refresh", "Session expired. Please sign in again.");
      }
      const u = (await db.query("SELECT id, email, display_name, is_owner, status, token_version, mfa_required FROM users WHERE id=$1", [s.user_id])).rows[0];
      if (!u || u.status !== "active") {
        await db.query("UPDATE sessions SET revoked_at=$2, revoke_reason='user_inactive' WHERE family_id=$1 AND revoked_at IS NULL", [s.family_id, now]);
        await db.query("COMMIT"); await db.query("BEGIN");
        throw unauthorized("auth.invalid_refresh", "Session expired. Please sign in again.");
      }
      const tokens = await this.openSession(db, {
        userId: u.id, familyId: s.family_id, mfaPassed: s.mfa_passed, tokenVersion: u.token_version, ip: i.ip, ua: i.ua,
        absoluteExpiresAt: new Date(s.absolute_expires_at),
      });
      return { ...tokens, user: { id: u.id, email: u.email, displayName: u.display_name, isOwner: u.is_owner } };
    });
  }

  async logout(refreshToken: string | undefined) {
    if (!refreshToken) return;
    const now = this.d.now();
    const s = (await this.d.authPool.query("SELECT family_id, user_id FROM sessions WHERE refresh_hash=$1", [sha256Hex(refreshToken)])).rows[0];
    if (!s) return;
    await this.d.authPool.query("UPDATE sessions SET revoked_at=$2, revoke_reason='logout' WHERE family_id=$1 AND revoked_at IS NULL", [s.family_id, now]);
    await this.audit(this.d.authPool, "auth.logout", s.user_id);
  }

  // ------------------------------------------------------------------ per-request authentication
  /** Verifies the JWT and then re-checks the DB, so revocation / disabling / token_version bumps take effect IMMEDIATELY. */
  async authenticate(bearer: string): Promise<AuthContext> {
    let claims;
    try {
      claims = (await jwtVerify(bearer, this.d.jwt.publicKey, {
        issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithms: ["EdDSA"], currentDate: this.d.now(),
      })).payload;
    } catch {
      throw unauthorized("auth.invalid_token", "Your session is invalid or has expired.");
    }
    const sid = claims["sid"], sub = claims.sub, tv = claims["tv"];
    if (typeof sid !== "string" || typeof sub !== "string" || typeof tv !== "number") throw unauthorized("auth.invalid_token");
    const r = (await this.d.authPool.query(
      `SELECT u.id, u.email, u.display_name, u.is_owner, u.status, u.token_version, u.mfa_required,
              s.id AS sid, s.family_id, s.mfa_passed, s.revoked_at, s.absolute_expires_at
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = $1 AND u.id = $2`,
      [sid, sub],
    )).rows[0];
    const now = this.d.now();
    if (!r || r.revoked_at || r.status !== "active" || r.token_version !== tv || new Date(r.absolute_expires_at) <= now) {
      throw unauthorized("auth.invalid_token", "Your session is invalid or has expired.");
    }
    return {
      userId: r.id, sessionId: r.sid, familyId: r.family_id, email: r.email, displayName: r.display_name,
      isOwner: r.is_owner, mfaRequired: r.mfa_required, mfaPassed: r.mfa_passed,
    };
  }

  // ------------------------------------------------------------------ MFA
  /**
   * Starts authenticator enrolment. A password-only session may NOT bind an authenticator on its own (audit S-02):
   * it needs the one-time enrolment code the owner issued for this account. The only exception is the owner's first
   * enrolment (bootstrap), when the owner account has no authenticator at all.
   */
  async enrollMfa(ctx: AuthContext, enrollmentCode?: string) {
    const pool = this.d.authPool;
    if ((await pool.query("SELECT 1 FROM mfa_factors WHERE user_id=$1 AND kind='totp' AND confirmed_at IS NOT NULL", [ctx.userId])).rowCount) {
      throw new HttpError(409, "mfa.already_enrolled", "Two-factor authentication is already enabled.");
    }
    if (!ctx.isOwner) {
      const c = (await pool.query("SELECT mfa_enroll_hash, mfa_enroll_expires_at FROM user_credentials WHERE user_id=$1", [ctx.userId])).rows[0];
      const valid = c?.mfa_enroll_hash && enrollmentCode
        && new Date(c.mfa_enroll_expires_at) > this.d.now()
        && timingSafeEqual(Buffer.from(sha256Hex(normalizeEnrollmentCode(enrollmentCode))), Buffer.from(c.mfa_enroll_hash));
      if (!valid) {
        await this.audit(pool, "auth.mfa_enroll_refused", ctx.userId, { codeGiven: Boolean(enrollmentCode) });
        throw new HttpError(403, "mfa.enrollment_code_required", "Ask the owner for a two-factor setup code, then enter it here.");
      }
    }
    const secret = base32Encode(randomBytes(20));
    await tx(pool, async (db) => {
      await db.query("DELETE FROM mfa_factors WHERE user_id=$1 AND confirmed_at IS NULL", [ctx.userId]);
      await db.query("INSERT INTO mfa_factors (user_id, kind, secret_enc) VALUES ($1,'totp',$2)", [ctx.userId, encrypt(this.d.mfaKey, secret)]);
    });
    return { secret, otpauthUri: otpauthUri(secret, ctx.email) };
  }

  async confirmMfa(ctx: AuthContext, code: string) {
    const pool = this.d.authPool;
    const f = (await pool.query("SELECT id, secret_enc FROM mfa_factors WHERE user_id=$1 AND kind='totp' AND confirmed_at IS NULL ORDER BY created_at DESC LIMIT 1", [ctx.userId])).rows[0];
    if (!f) throw new HttpError(409, "mfa.not_started", "Start two-factor enrollment first.");
    const step = verifyTotp(base32Decode(decrypt(this.d.mfaKey, f.secret_enc)), code, this.d.now().getTime());
    if (step === null) throw new HttpError(401, "auth.invalid_code", "The verification code is incorrect.");
    await tx(pool, async (db) => {
      await db.query("UPDATE mfa_factors SET confirmed_at=$2, last_used_step=$3 WHERE id=$1", [f.id, this.d.now(), step]);
      await db.query("UPDATE sessions SET mfa_passed=true WHERE family_id=$1", [ctx.familyId]);
      // the enrolment code is single-use: it is spent once an authenticator is bound
      await db.query("UPDATE user_credentials SET mfa_enroll_hash=NULL, mfa_enroll_expires_at=NULL WHERE user_id=$1", [ctx.userId]);
      await this.audit(db, "auth.mfa_enrolled", ctx.userId);
    });
  }

  /**
   * Owner action: removes the account's authenticator (lost phone, new staff member), signs it out everywhere and issues a
   * one-time enrolment code. The code is returned ONCE, to be handed over in person or by phone, and only its hash is kept.
   */
  async issueMfaEnrollment(targetUserId: string, actorId: string) {
    if (targetUserId === actorId) throw new HttpError(409, "mfa.reset_self", "You cannot reset your own two-factor authentication here.");
    const now = this.d.now();
    const code = newEnrollmentCode();
    const expiresAt = new Date(now.getTime() + ENROLLMENT_CODE_TTL_SEC * 1000);
    return tx(this.d.authPool, async (db) => {
      const u = (await db.query("SELECT id, is_owner FROM users WHERE id=$1 FOR UPDATE", [targetUserId])).rows[0];
      if (!u) throw new HttpError(404, "user.not_found", "User not found.");
      if (u.is_owner) throw new HttpError(409, "mfa.reset_owner", "The owner's two-factor authentication cannot be reset here.");
      const removed = await db.query("DELETE FROM mfa_factors WHERE user_id=$1", [targetUserId]);
      await db.query("UPDATE users SET token_version = token_version + 1 WHERE id=$1", [targetUserId]);
      await db.query("UPDATE sessions SET revoked_at=$2, revoke_reason='mfa_reset' WHERE user_id=$1 AND revoked_at IS NULL", [targetUserId, now]);
      await db.query("UPDATE user_credentials SET mfa_enroll_hash=$2, mfa_enroll_expires_at=$3 WHERE user_id=$1", [targetUserId, sha256Hex(code), expiresAt]);
      await this.audit(db, "auth.mfa_enrollment_issued", actorId, { target: targetUserId, factorsRemoved: removed.rowCount, expiresAt }, targetUserId);
      return { enrollmentCode: formatEnrollmentCode(code), expiresAt: expiresAt.toISOString() };
    });
  }

  // ------------------------------------------------------------------ administration
  /** Instantly invalidates every session AND every outstanding access token of a user. */
  async revokeAllSessions(targetUserId: string, actorId: string, reason: string) {
    const now = this.d.now();
    return tx(this.d.authPool, async (db) => {
      await db.query("UPDATE users SET token_version = token_version + 1 WHERE id=$1", [targetUserId]);
      const r = await db.query("UPDATE sessions SET revoked_at=$2, revoke_reason=$3 WHERE user_id=$1 AND revoked_at IS NULL", [targetUserId, now, reason]);
      await this.audit(db, "auth.sessions_revoked", actorId, { target: targetUserId, count: r.rowCount, reason }, targetUserId);
      return r.rowCount ?? 0;
    });
  }

  async me(ctx: AuthContext) {
    const grants = (await this.d.authPool.query(
      `SELECT permission, scope_kind, scope_ref, expires_at FROM scope_grants
        WHERE user_id=$1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
      [ctx.userId],
    )).rows;
    const enrolled = (await this.d.authPool.query("SELECT 1 FROM mfa_factors WHERE user_id=$1 AND confirmed_at IS NOT NULL", [ctx.userId])).rowCount! > 0;
    return {
      id: ctx.userId, email: ctx.email, displayName: ctx.displayName, isOwner: ctx.isOwner,
      mfa: { required: ctx.mfaRequired, enrolled, passed: ctx.mfaPassed },
      grants: grants.map((g) => ({ permission: g.permission, scope: { kind: g.scope_kind, ref: g.scope_ref }, expiresAt: g.expires_at })),
    };
  }
}

export { hashPassword };
