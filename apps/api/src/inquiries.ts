import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, forbidden, notFound, parse } from "./errors";
import { importApplicationPhoto } from "./application-import";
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
  residenceCountry: z.string().trim().min(2).max(80).optional().or(z.literal("")),
  nationality: z.string().trim().min(2).max(80).optional().or(z.literal("")),
  locale: z.enum(["en", "ar"]).default("en"),
  consent: z.literal(true, { error: "consent is required" }),
  website: z.string().max(200).optional(), // honeypot: real visitors never see or fill this field
});

const listQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().max(200).optional(),
  status: z.enum(["new", "contacted", "closed"]).optional(),
  route: z.enum(["inside_albania", "abroad", "general"]).optional(),
  // Blueprint §07 filters: not assigned, the Inside Albania handler, another local staff member, failed move.
  assignment: z.enum(["unassigned", "handler", "other_local", "failed"]).optional(),
});
const convertBody = z.strictObject({ candidateId: z.uuid().optional() });
const settingsBody = z.strictObject({ handlerUserId: z.uuid().nullable(), departmentId: z.uuid().nullable() });
const patchBody = z.strictObject({ version: z.number().int().positive(), status: z.enum(["new", "contacted", "closed"]) });
const idParam = z.strictObject({ id: z.uuid() });
const cursorShape = z.tuple([z.string().max(64), z.uuid()]);

const COLS = `id, status, interest, full_name, email, phone, country, message, locale, source, email_verified, consent_version, consent_at,
  handled_by, handled_at, created_at, updated_at, version, route, residence_country, nationality, route_conflict, assigned_user_id,
  assignment_state, approval_state, candidate_id, converted_at, (application_id IS NOT NULL) AS has_application,
  (SELECT display_name FROM users u WHERE u.id = inquiries.assigned_user_id) AS assigned_user_name`;
type Row = Record<string, any>;
const toInquiry = (r: Row) => ({
  id: r.id, status: r.status, interest: r.interest, fullName: r.full_name, email: r.email, phone: r.phone, country: r.country,
  message: r.message, locale: r.locale, source: r.source, emailVerified: r.email_verified, consentVersion: r.consent_version,
  consentAt: r.consent_at, handledBy: r.handled_by, handledAt: r.handled_at, createdAt: r.created_at, updatedAt: r.updated_at, version: r.version,
  route: r.route, residenceCountry: r.residence_country, nationality: r.nationality, routeConflict: r.route_conflict,
  assignedUserId: r.assigned_user_id, assignedUserName: r.assigned_user_name, assignmentState: r.assignment_state,
  approvalState: r.approval_state, candidateId: r.candidate_id, convertedAt: r.converted_at, hasApplication: r.has_application === true,
});
const PROBLEMS = ["not_configured", "user_inactive", "no_permission"] as const;

// Business-rule refusals raised by the routing and approval functions (SQLSTATE P0001 + HINT).
const RULES: Record<string, string> = {
  "rule.inquiry_converted": "This request is already a candidate.",
  "rule.inquiry_candidate": "That candidate cannot be linked.",
  "rule.inquiry_candidate_linked": "That candidate is already linked to another request.",
  "rule.reassign_user_inactive": "This staff member is not active.",
  "rule.reassign_department": "This department does not exist.",
};
const mapDbError = (e: any): never => {
  if (e?.code === "P0001" && RULES[e.hint]) throw new HttpError(409, e.hint, RULES[e.hint]!);
  if (e?.code === "P0002") throw notFound("Inquiry");
  throw e;
};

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
    await deps.appPool.query("SELECT gb.submit_inquiry($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [
      b.interest, b.fullName, b.email, b.phone ?? "", b.country ?? "", b.message ?? "", b.locale, CONSENT_VERSION,
      b.residenceCountry ?? "", b.nationality ?? "",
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
      if (q.route) where.push(`route = ${p(q.route)}`);
      if (q.assignment === "failed") where.push("assignment_state = 'failed'");
      if (q.assignment === "unassigned") where.push("route = 'inside_albania' AND assignment_state = 'needs_assignment'");
      if (q.assignment === "handler" || q.assignment === "other_local") {
        const h = (await db.query("SELECT gb.inside_albania_handler_id() AS h")).rows[0].h ?? null;
        where.push(q.assignment === "handler"
          ? `assignment_state = 'assigned' AND assigned_user_id = ${p(h)}::uuid`
          : `route = 'inside_albania' AND assignment_state = 'assigned' AND assigned_user_id IS DISTINCT FROM ${p(h)}::uuid`);
      }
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

  // ---- Inside Albania routing (blueprint §07) --------------------------------------------------------------------------
  app.get("/api/v1/inquiries/:id/assignments", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      if (!(await db.query("SELECT 1 FROM inquiries WHERE id=$1", [id])).rows[0]) throw notFound("Inquiry");
      const rows = (await db.query(
        `SELECT a.id, a.outcome, a.problem, a.old_route, a.changed_at,
                (SELECT display_name FROM users u WHERE u.id = a.old_user_id) AS old_user_name,
                (SELECT display_name FROM users u WHERE u.id = a.new_user_id) AS new_user_name,
                (SELECT display_name FROM users u WHERE u.id = a.changed_by) AS changed_by_name
           FROM inquiry_assignments a WHERE a.inquiry_id = $1 ORDER BY a.changed_at DESC, a.id DESC`, [id])).rows;
      return { items: rows.map((r) => ({ id: r.id, outcome: r.outcome, problem: r.problem, oldRoute: r.old_route, at: r.changed_at,
        oldUserName: r.old_user_name, newUserName: r.new_user_name, changedByName: r.changed_by_name })) };
    });
  });

  app.post("/api/v1/inquiries/:id/assign-inside-albania", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const outcome = (await db.query("SELECT gb.assign_inside_albania($1) AS o", [id]).catch(mapDbError)).rows[0].o as string;
      const row = (await db.query(`SELECT ${COLS} FROM inquiries WHERE id=$1`, [id])).rows[0];
      const problem = outcome === "assigned" ? null
        : ((await db.query("SELECT problem FROM gb.inside_albania_settings()")).rows[0]?.problem ?? "not_configured");
      return { outcome, problem, inquiry: toInquiry(row) };
    });
  });

  app.post("/api/v1/inquiries/:id/convert", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(convertBody, req.body ?? {});
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const before = (await db.query("SELECT approval_state, (application_id IS NOT NULL) AS has_application FROM inquiries WHERE id=$1", [id])).rows[0] as Row | undefined;
      const candidateId = (await db.query("SELECT gb.convert_inquiry($1,$2) AS c", [id, b.candidateId ?? null]).catch(mapDbError)).rows[0].c as string;
      const row = (await db.query(`SELECT ${COLS} FROM inquiries WHERE id=$1`, [id])).rows[0];
      // A NEW candidate made from a website application: the database function has filled in the details and copied the files;
      // the photo needs picture processing, so it is imported here. A second approval of the same enquiry changes nothing.
      const fromApplication = !b.candidateId && before?.has_application === true && before.approval_state === "pending";
      const photo = fromApplication ? await importApplicationPhoto(db, id, candidateId, ctx.userId, req.id) : null;
      return { candidateId, inquiry: toInquiry(row), fromApplication, photo };
    });
  });

  app.get("/api/v1/settings/inside-albania", async (req) => {
    const ctx = guard(req);
    if (!ctx.isOwner) throw forbidden();
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const s = (await db.query("SELECT * FROM gb.inside_albania_settings()")).rows[0];
      const users = (await db.query("SELECT id, display_name FROM users WHERE status = 'active' ORDER BY display_name")).rows;
      const depts = (await db.query("SELECT id, name FROM gb.department_options()")).rows;
      return {
        handlerUserId: s?.handler_user_id ?? null, handlerName: s?.handler_name ?? null, departmentId: s?.department_id ?? null,
        problem: (s?.problem ?? null) as (typeof PROBLEMS)[number] | null,
        options: { users: users.map((u) => ({ id: u.id, name: u.display_name })), departments: depts.map((d) => ({ id: d.id, name: d.name })) },
      };
    });
  });

  app.put("/api/v1/settings/inside-albania", async (req) => {
    const ctx = guard(req);
    const b = parse(settingsBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_inside_albania_handler($1,$2)", [b.handlerUserId, b.departmentId]).catch(mapDbError);
      const s = (await db.query("SELECT * FROM gb.inside_albania_settings()")).rows[0];
      return { handlerUserId: s.handler_user_id, handlerName: s.handler_name, departmentId: s.department_id, problem: s.problem };
    });
  });
}
