import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, forbidden, notFound, parse } from "./errors";
import type { AuthContext } from "./auth";

export const CONSENT_VERSION = "privacy-2026-12-draft"; // bump when the privacy notice text changes (legal review pending, docs/10)
export const INTERESTS = ["albania_inside", "albania_abroad", "romania", "canada_job_search", "tourist_visa", "employer", "agency", "other"] as const;

const publicBody = z.strictObject({
  interest: z.enum(INTERESTS),
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().max(254).pipe(z.email()),
  phone: z.string().trim().regex(/^\+?[0-9 ()-]{6,24}$/, "invalid phone").optional().or(z.literal("")),
  country: z.string().trim().min(2).max(80).optional().or(z.literal("")),
  message: z.string().trim().max(1000).optional().or(z.literal("")),
  locale: z.enum(["en", "ar"]).default("en"),
  consent: z.literal(true, { error: "consent is required" }),
  website: z.string().max(200).optional(), // honeypot: real visitors never see or fill this field
});

const listQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().max(200).optional(),
  status: z.enum(["new", "contacted", "closed"]).optional(),
});
const patchBody = z.strictObject({ version: z.number().int().positive(), status: z.enum(["new", "contacted", "closed"]) });
const idParam = z.strictObject({ id: z.uuid() });
const cursorShape = z.tuple([z.string().max(64), z.uuid()]);

const COLS = "id, status, interest, full_name, email, phone, country, message, locale, source, email_verified, consent_version, consent_at, handled_by, handled_at, created_at, updated_at, version";
type Row = Record<string, any>;
const toInquiry = (r: Row) => ({
  id: r.id, status: r.status, interest: r.interest, fullName: r.full_name, email: r.email, phone: r.phone, country: r.country,
  message: r.message, locale: r.locale, source: r.source, emailVerified: r.email_verified, consentVersion: r.consent_version,
  consentAt: r.consent_at, handledBy: r.handled_by, handledAt: r.handled_at, createdAt: r.created_at, updatedAt: r.updated_at, version: r.version,
});

export function registerInquiryRoutes(
  app: FastifyInstance,
  deps: { appPool: Pool; publicRateLimit: number; allowedOrigins: readonly string[] },
  guard: (req: any) => AuthContext,
) {
  // ---- PUBLIC (anonymous): the website contact / application-interest form ----------------------------------------
  app.post("/api/v1/public/inquiries", { config: { rateLimit: { max: deps.publicRateLimit, timeWindow: "1 minute" } } }, async (req, reply) => {
    if (req.headers["x-gb-csrf"] !== "1") throw forbidden("csrf.missing", "Missing CSRF header.");
    const origin = req.headers.origin;
    if (origin && !deps.allowedOrigins.includes(origin)) throw forbidden("csrf.origin", "Origin not allowed.");
    const b = parse(publicBody, req.body);
    if (b.website) return reply.code(202).send({ received: true }); // bot: pretend success, store nothing, tell it nothing
    await deps.appPool.query("SELECT gb.submit_inquiry($1,$2,$3,$4,$5,$6,$7,$8)", [
      b.interest, b.fullName, b.email, b.phone ?? "", b.country ?? "", b.message ?? "", b.locale, CONSENT_VERSION,
    ]);
    // Same answer whether new or a duplicate within 24 h: nothing about stored data is revealed to an anonymous caller.
    return reply.code(202).send({ received: true });
  });

  // ---- STAFF (authenticated; RLS decides what each person may see) --------------------------------------------------
  app.get("/api/v1/inquiries", async (req) => {
    const ctx = guard(req);
    const q = parse(listQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const where: string[] = [];
      const params: unknown[] = [];
      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
      if (q.status) where.push(`status = ${p(q.status)}`);
      const base = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const total = Number((await db.query(`SELECT count(*) AS n FROM inquiries ${base}`, params)).rows[0].n);
      if (q.cursor) {
        let c: z.infer<typeof cursorShape>;
        try { c = cursorShape.parse(JSON.parse(Buffer.from(q.cursor, "base64url").toString("utf8"))); }
        catch { throw new HttpError(422, "validation.failed", "The cursor is invalid."); }
        where.push(`(created_at, id) < (${p(c[0])}::timestamptz, ${p(c[1])}::uuid)`);
      }
      const rows = (await db.query(
        `SELECT ${COLS}, created_at::text AS cursor_ts FROM inquiries ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ${p(q.limit + 1)}`,
        params,
      )).rows;
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return { items: page.map(toInquiry), total, nextCursor: rows.length > q.limit && last ? Buffer.from(JSON.stringify([last.cursor_ts, last.id])).toString("base64url") : null };
    });
  });

  app.patch("/api/v1/inquiries/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(patchBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const handled = b.status === "new";
      const r = await db.query(
        `UPDATE inquiries SET status=$3, handled_by=$4, handled_at=$5 WHERE id=$1 AND version=$2 RETURNING ${COLS}`,
        [id, b.version, b.status, handled ? null : ctx.userId, handled ? null : new Date()],
      );
      if (r.rows[0]) {
        await db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,'inquiry.status_changed','inquiry',$2,$3,$4)",
          [ctx.userId, id, JSON.stringify({ status: b.status }), req.id]);
        return toInquiry(r.rows[0]);
      }
      const cur = (await db.query("SELECT version FROM inquiries WHERE id=$1", [id])).rows[0];
      if (!cur) throw notFound("Inquiry");
      if (cur.version !== b.version) throw new HttpError(409, "conflict.version", "This record was changed by someone else.", { currentVersion: cur.version });
      throw forbidden();
    });
  });
}
