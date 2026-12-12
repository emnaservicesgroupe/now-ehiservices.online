import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import type { Pool } from "pg";
import { z } from "zod";
import { AuthService, type AuthContext, type AuthDeps } from "./auth";
import { registerCandidateRoutes } from "./candidates";
import { registerInquiryRoutes } from "./inquiries";
import { registerWorldClockRoutes } from "./world-clocks";
import { registerAgentAlertRoutes } from "./agent-alerts";
import { registerAgentRoutes } from "./agent-routes";
import { registerExportRoutes } from "./export-candidates";
import { registerWebsiteApplicationRoutes } from "./website-applications";
import { registerEmployerRequestRoutes } from "./employer-requests";
import { registerInterviewRoutes } from "./interviews";
import { registerAgencyRoutes } from "./agencies";
import { registerPriceRoutes } from "./prices";
import { registerLedgerRoutes } from "./ledger";
import { registerFinanceRoutes } from "./finance";
import { registerServiceRoutes } from "./services";
import { registerRecruiterRoutes } from "./recruiters";
import { registerLogoRoutes } from "./logos";
import { registerSpendingRoutes } from "./spending";
import { registerPayrollRoutes } from "./payroll";
import { registerCompanyRoutes } from "./company";
import { registerRecruitmentRoutes } from "./recruitment";
import { registerJobRoutes } from "./jobs";
import { registerPublicJobRoutes } from "./public-jobs";
import { registerCandidateFormRoutes } from "./candidate-forms";
import { registerCandidateDocumentRoutes } from "./candidate-documents";
import { registerRequiredDocumentRoutes } from "./required-documents";
import { registerCandidateShareRoutes } from "./candidate-shares";
import { registerTeamRoutes } from "./team";
import { registerTrackingRoutes } from "./tracking";
import { registerPortalRoutes } from "./portal";
import { registerChatRoutes } from "./chat";
import { registerIntakeRoutes } from "./intake";
import { registerAssistantRoutes } from "./assistant";
import { registerConsentRoutes } from "./consents";
import type { FileStore, Scanner } from "./document-services";
import { registerCandidateDetailRoutes } from "./candidate-details";
import { registerDuplicateRoutes } from "./duplicates";
import { registerAssignmentRoutes } from "./assignments";
import { registerCalendarRoutes } from "./calendar";
import { pgRateLimitStore } from "./rate-store";
import { HttpError, forbidden, parse, unauthorized } from "./errors";

export type AppDeps = AuthDeps & Readonly<{
  appPool: Pool; // connects as gb_app — subject to row-level security
  allowedOrigins: readonly string[];
  cookieSecure: boolean;
  trustProxy: boolean;
  rateLimit: { global: number; login: number; public: number };
  logger: boolean;
  /** How many agent tool calls one person may make per day (Tirane calendar day). Default 500. */
  agentDailyCap?: number;
  /** Exports per person per minute (default 20): an export reads many records and writes a file. */
  exportRateLimit?: number;
  /** 32 bytes from the key store for personal identifiers; when absent, derived (HKDF, own labels) from mfaKey. */
  piiKey?: Buffer;
  /** Virus scanner for uploaded documents (ClamAV). Absent = documents are stored without a scan result. */
  scanner?: Scanner;
  /** Private S3-compatible bucket for document files. Absent = the bytes stay in PostgreSQL. */
  fileStore?: FileStore;
}>;

declare module "fastify" {
  interface FastifyRequest { auth?: AuthContext }
}

const REFRESH_COOKIE = "gb_refresh";
const AUTH_PATH = "/api/v1/auth";

const loginBody = z.strictObject({
  email: z.string().trim().max(254).pipe(z.email()),
  password: z.string().min(1).max(256),
  totp: z.string().max(10).optional(),
});
const codeBody = z.strictObject({ code: z.string().regex(/^\d{6}$/, "must be 6 digits") });
const userIdParam = z.strictObject({ id: z.uuid() });

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    trustProxy: deps.trustProxy,
    genReqId: () => randomUUID(),
    bodyLimit: 1_048_576,
    logger: deps.logger
      ? { level: "info", redact: ["req.headers.authorization", "req.headers.cookie", "res.headers['set-cookie']"] }
      : false,
  });
  const auth = new AuthService(deps);

  await app.register(helmet, { contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } } });
  await app.register(cookie);
  // Per-route limits (login, refresh, public form) are counted in PostgreSQL so every replica shares them;
  // the global limit is a coarse per-replica guard kept in memory (see rate-store.ts).
  await app.register(rateLimit, { global: true, max: deps.rateLimit.global, timeWindow: "1 minute", store: pgRateLimitStore(deps.authPool) });

  app.addHook("onSend", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    reply.header("x-request-id", req.id);
  });

  // ---- errors: stable codes, no internals, no echo of submitted values -------------------------------------------
  app.setErrorHandler((err: any, req, reply) => {
    const requestId = req.id;
    const send = (status: number, code: string, message: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
      reply.code(status).headers(headers).send({ error: { code, message, requestId, ...extra } });

    if (err instanceof HttpError) return send(err.status, err.code, err.message, err.extra, err.headers);
    if (err.statusCode === 429) return send(429, "rate_limited", "Too many requests. Please slow down.", {}, { "Retry-After": "60" });
    switch (err.code) { // PostgreSQL SQLSTATEs
      case "42501": return send(403, "auth.forbidden", "You do not have permission to do this.");
      case "23505": return send(409, "conflict.duplicate", "A record with these details already exists.");
      case "23503": return send(422, "validation.reference", "A referenced record does not exist.");
      case "23514": case "22P02": return send(422, "validation.failed", "The request is invalid.");
      case "40001": case "40P01": return send(409, "conflict.retry", "The operation conflicted with another change; retry.");
    }
    // A business rule enforced in the database (RAISE ... HINT = 'rule.x') that no module mapped more precisely.
    if (err.code === "P0001" && typeof err.hint === "string" && /^rule\.[a-z_]+$/.test(err.hint)) {
      return send(409, err.hint, "This action is not allowed by a business rule.");
    }
    if (err.code === "P0002") return send(404, "not_found", "Not found.");
    if (err.statusCode === 413) return send(413, "payload_too_large", "The upload is too large.");
    if (typeof err.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 500) {
      return send(err.statusCode, "request.invalid", "The request could not be processed.");
    }
    req.log.error({ err }, "unhandled error"); // the logger redacts credentials; the client sees nothing internal
    return send(500, "internal", "Something went wrong.");
  });

  // ---- helpers ---------------------------------------------------------------------------------------------------
  /** Cookie-authenticated or credential-posting routes must come from our own pages (custom header + Origin allow-list). */
  const assertBrowserRequest = (req: FastifyRequest) => {
    if (req.headers["x-gb-csrf"] !== "1") throw forbidden("csrf.missing", "Missing CSRF header.");
    const origin = req.headers.origin;
    if (origin && !deps.allowedOrigins.includes(origin)) throw forbidden("csrf.origin", "Origin not allowed.");
  };
  const setRefreshCookie = (reply: any, token: string, maxAgeSec: number) =>
    reply.setCookie(REFRESH_COOKIE, token, { httpOnly: true, secure: deps.cookieSecure, sameSite: "strict", path: AUTH_PATH, maxAge: maxAgeSec });
  const clearRefreshCookie = (reply: any) =>
    reply.clearCookie(REFRESH_COOKIE, { httpOnly: true, secure: deps.cookieSecure, sameSite: "strict", path: AUTH_PATH });
  const ip = (req: FastifyRequest) => req.ip ?? null;
  const ua = (req: FastifyRequest) => (typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null);

  /** Authenticates and attaches the context. `allowPendingMfa` is only for the MFA enrollment endpoints. */
  const authenticate = async (req: FastifyRequest, allowPendingMfa = false): Promise<AuthContext> => {
    const h = req.headers.authorization;
    if (typeof h !== "string" || !h.startsWith("Bearer ")) throw unauthorized();
    const ctx = await auth.authenticate(h.slice(7));
    if (ctx.mfaRequired && !ctx.mfaPassed && !allowPendingMfa) {
      throw forbidden("auth.mfa_enrollment_required", "Two-factor authentication must be set up before using the system.");
    }
    req.auth = ctx;
    return ctx;
  };
  // Candidate routes are sync-guarded: an onRequest hook authenticates first, the guard just reads the result.
  app.addHook("preHandler", async (req) => {
    if (req.url.startsWith("/api/v1/candidates") || req.url.startsWith("/api/v1/users") || req.url.startsWith("/api/v1/documents") || req.url.startsWith("/api/v1/inquiries") || req.url.startsWith("/api/v1/employers") || req.url.startsWith("/api/v1/applications") || req.url.startsWith("/api/v1/jobs") || req.url.startsWith("/api/v1/duplicate-reviews") || req.url.startsWith("/api/v1/candidate-merges") || req.url.startsWith("/api/v1/calendar") || req.url.startsWith("/api/v1/settings") || req.url.startsWith("/api/v1/employer-requests") || req.url.startsWith("/api/v1/interviews") || req.url.startsWith("/api/v1/employer-documents") || req.url.startsWith("/api/v1/agencies") || req.url.startsWith("/api/v1/agency-follow-ups") || req.url.startsWith("/api/v1/price-rules") || req.url.startsWith("/api/v1/ledger") || req.url.startsWith("/api/v1/finance") || req.url.startsWith("/api/v1/services") || req.url.startsWith("/api/v1/service-orders") || req.url.startsWith("/api/v1/recruiters") || req.url.startsWith("/api/v1/logos") || req.url.startsWith("/api/v1/spending") || req.url.startsWith("/api/v1/salaries") || req.url.startsWith("/api/v1/company-profile") || req.url.startsWith("/api/v1/form-templates") || req.url.startsWith("/api/v1/reports") || req.url.startsWith("/api/v1/required-documents") || req.url.startsWith("/api/v1/missing-documents") || req.url.startsWith("/api/v1/candidate-shares") || req.url.startsWith("/api/v1/team") || req.url.startsWith("/api/v1/me/agency") || req.url.startsWith("/api/v1/agent/") || req.url.startsWith("/api/v1/exports/") || req.url.startsWith("/api/v1/portal-uploads/") || req.url.startsWith("/api/v1/chat/") || req.url.startsWith("/api/v1/assistant/")) await authenticate(req);
  });
  const guard = (req: FastifyRequest): AuthContext => {
    if (!req.auth) throw unauthorized();
    return req.auth;
  };

  // ---- health ----------------------------------------------------------------------------------------------------
  app.get("/healthz", { config: { rateLimit: false } }, async () => ({ status: "ok" })); // liveness: no dependencies
  app.get("/readyz", { config: { rateLimit: false } }, async (_req, reply) => {
    try {
      await Promise.all([deps.appPool.query("SELECT 1"), deps.authPool.query("SELECT 1")]);
      return { status: "ready" };
    } catch {
      return reply.code(503).send({ status: "unavailable" });
    }
  });

  // ---- auth ------------------------------------------------------------------------------------------------------
  app.post(`${AUTH_PATH}/login`, { config: { rateLimit: { max: deps.rateLimit.login, timeWindow: "1 minute" } } }, async (req, reply) => {
    assertBrowserRequest(req);
    const b = parse(loginBody, req.body);
    const r = await auth.login({ email: b.email, password: b.password, totp: b.totp, ip: ip(req), ua: ua(req) });
    setRefreshCookie(reply, r.refreshToken, r.refreshMaxAgeSec);
    return { accessToken: r.accessToken, expiresIn: r.expiresIn, user: r.user, mfa: r.mfa };
  });

  app.post(`${AUTH_PATH}/refresh`, { config: { rateLimit: { max: deps.rateLimit.login * 6, timeWindow: "1 minute" } } }, async (req, reply) => {
    assertBrowserRequest(req);
    const token = req.cookies[REFRESH_COOKIE];
    if (!token) throw unauthorized("auth.invalid_refresh", "Session expired. Please sign in again.");
    try {
      const r = await auth.refresh({ refreshToken: token, ip: ip(req), ua: ua(req) });
      setRefreshCookie(reply, r.refreshToken, r.refreshMaxAgeSec);
      return { accessToken: r.accessToken, expiresIn: r.expiresIn, user: r.user };
    } catch (e) {
      if (e instanceof HttpError && e.status === 401) clearRefreshCookie(reply);
      throw e;
    }
  });

  app.post(`${AUTH_PATH}/logout`, async (req, reply) => {
    assertBrowserRequest(req);
    await auth.logout(req.cookies[REFRESH_COOKIE]);
    clearRefreshCookie(reply);
    return reply.code(204).send();
  });

  app.get(`${AUTH_PATH}/me`, async (req) => auth.me(await authenticate(req, true)));

  app.post(`${AUTH_PATH}/mfa/enroll`, async (req) => auth.enrollMfa(await authenticate(req, true)));
  app.post(`${AUTH_PATH}/mfa/confirm`, async (req, reply) => {
    const ctx = await authenticate(req, true);
    await auth.confirmMfa(ctx, parse(codeBody, req.body).code);
    return reply.code(204).send();
  });

  // ---- administration (owner-only until the delegable `user:manage` permission lands) ----------------------------------
  app.post("/api/v1/users/:id/revoke-sessions", async (req) => {
    const ctx = guard(req);
    const { id } = parse(userIdParam, req.params);
    if (id !== ctx.userId && !ctx.isOwner) throw forbidden();
    return { revoked: await auth.revokeAllSessions(id, ctx.userId, id === ctx.userId ? "self_revoke_all" : "admin_revoke") };
  });

  // ---- reference data (non-sensitive lookups for form pickers) -------------------------------------------------------
  app.get("/api/v1/reference/entities", async (req) => {
    await authenticate(req);
    const r = await deps.authPool.query("SELECT id, name FROM legal_entities ORDER BY name");
    return { items: r.rows.map((e) => ({ id: e.id, name: e.name })) };
  });

  registerCandidateRoutes(app, { appPool: deps.appPool }, guard);
  registerCandidateFormRoutes(app, { appPool: deps.appPool }, guard);
  registerLogoRoutes(app, { appPool: deps.appPool }, guard);
  registerSpendingRoutes(app, { appPool: deps.appPool }, guard);
  registerPayrollRoutes(app, { appPool: deps.appPool }, guard);
  registerCompanyRoutes(app, { appPool: deps.appPool, authPool: deps.authPool, publicRateLimit: deps.rateLimit.public }, guard);
  registerRequiredDocumentRoutes(app, { appPool: deps.appPool }, guard);
  registerCandidateShareRoutes(app, { appPool: deps.appPool, publicRateLimit: deps.rateLimit.public }, guard);
  registerTeamRoutes(app, { appPool: deps.appPool, authPool: deps.authPool, publicRateLimit: deps.rateLimit.public }, guard);
  registerTrackingRoutes(app, { appPool: deps.appPool, publicRateLimit: deps.rateLimit.public }, guard);
  registerPortalRoutes(app, { appPool: deps.appPool, publicRateLimit: deps.rateLimit.public, allowedOrigins: deps.allowedOrigins, scanner: deps.scanner }, guard);
  registerChatRoutes(app, { appPool: deps.appPool, scanner: deps.scanner }, guard);
    registerCandidateDocumentRoutes(app, { appPool: deps.appPool, scanner: deps.scanner, fileStore: deps.fileStore }, guard);
  registerRecruitmentRoutes(app, { appPool: deps.appPool }, guard);
  registerEmployerRequestRoutes(app, { appPool: deps.appPool }, guard);
  registerInterviewRoutes(app, { appPool: deps.appPool }, guard);
  registerAgencyRoutes(app, { appPool: deps.appPool }, guard);
  registerPriceRoutes(app, { appPool: deps.appPool }, guard);
  registerLedgerRoutes(app, { appPool: deps.appPool }, guard);
  registerFinanceRoutes(app, { appPool: deps.appPool }, guard);
  registerServiceRoutes(app, { appPool: deps.appPool }, guard);
  registerRecruiterRoutes(app, { appPool: deps.appPool }, guard);
  registerInquiryRoutes(app, { appPool: deps.appPool, publicRateLimit: deps.rateLimit.public, allowedOrigins: deps.allowedOrigins }, guard);
  registerWebsiteApplicationRoutes(app, { appPool: deps.appPool, publicRateLimit: deps.rateLimit.public, allowedOrigins: deps.allowedOrigins, scanner: deps.scanner }, guard);
  registerWorldClockRoutes(app, { appPool: deps.appPool }, guard);
  registerAgentAlertRoutes(app, { appPool: deps.appPool, authPool: deps.authPool }, guard);
  registerExportRoutes(app, { appPool: deps.appPool, perMinute: deps.exportRateLimit ?? 20 }, guard);
  registerAgentRoutes(app, { appPool: deps.appPool, authPool: deps.authPool, dailyCap: deps.agentDailyCap ?? 500 }, guard);
  registerJobRoutes(app, { appPool: deps.appPool }, guard);
  registerCandidateDetailRoutes(app, { appPool: deps.appPool, piiKey: deps.piiKey ?? deps.mfaKey }, guard);
  registerIntakeRoutes(app, { appPool: deps.appPool, piiKey: deps.piiKey ?? deps.mfaKey }, guard);
  registerAssistantRoutes(app, { appPool: deps.appPool, authPool: deps.authPool }, guard);
  registerConsentRoutes(app, { appPool: deps.appPool }, guard);
  registerDuplicateRoutes(app, { appPool: deps.appPool }, guard);
  registerAssignmentRoutes(app, { appPool: deps.appPool }, guard);
  registerCalendarRoutes(app, { appPool: deps.appPool, now: deps.now }, guard);
  registerPublicJobRoutes(app, { appPool: deps.appPool, publicRateLimit: deps.rateLimit.public });
  return app;
}
