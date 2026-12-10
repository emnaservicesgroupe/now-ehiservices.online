import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { sha256Hex } from "./security";
import { escapeLike, idempotent } from "./candidates";
import { audit, requireIdemKey, setClause } from "./employers";
import type { AuthContext } from "./auth";

// Jobs (an employer's job orders) and applications (a candidate put forward for a job).
// As everywhere: queries run as gb_app inside withActor(), so row-level security (migration 0006) decides
// visibility, and the application state rules live in a database trigger so no code path can skip them.

const PubStatus = z.enum(["draft", "published", "paused", "filled", "expired"]);
const AppStatus = z.enum(["draft", "submitted", "withdrawn", "cancelled"]);
const Response = z.enum(["awaiting", "accepted", "rejected"]);
const Country = z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "use a 2-letter country code");
const Currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "use a 3-letter currency code");
const opt = (max: number) => z.string().trim().max(max).optional().or(z.literal("")).transform((v) => (v ? v : null));
const nullableOpt = (max: number) => z.string().trim().max(max).nullable().optional().transform((v) => (v === undefined ? undefined : v || null));
const money = z.number().min(0).max(9_999_999_999);
const day = z.iso.date();

const jobFields = {
  title: z.string().trim().min(2).max(200),
  titleAr: z.string().trim().min(2).max(200),
  country: Country,
  city: z.string().trim().max(120),
  positions: z.number().int().min(1).max(10_000),
  salaryMin: money,
  salaryMax: money,
  currency: Currency,
  grossNet: z.enum(["gross", "net"]),
  hoursPerWeek: z.number().int().min(1).max(84),
  accommodation: z.boolean(),
  meals: z.boolean(),
  eligibility: z.enum(["inside", "outside", "both"]),
  deadline: day,
  description: z.string().trim().max(5000),
};
const salaryRule = (v: { salaryMin?: number | null | undefined; salaryMax?: number | null | undefined }) =>
  (v.salaryMin == null || v.salaryMax == null || v.salaryMin <= v.salaryMax);

const createJob = z.strictObject({
  employerId: z.uuid(),
  title: jobFields.title,
  titleAr: opt(200),
  country: Country,
  city: opt(120),
  positions: jobFields.positions.default(1),
  salaryMin: money.nullable().optional().transform((v) => v ?? null),
  salaryMax: money.nullable().optional().transform((v) => v ?? null),
  currency: Currency.optional().or(z.literal("")).transform((v) => (v ? v : null)),
  grossNet: jobFields.grossNet.nullable().optional().transform((v) => v ?? null),
  hoursPerWeek: jobFields.hoursPerWeek.nullable().optional().transform((v) => v ?? null),
  accommodation: z.boolean().nullable().optional().transform((v) => v ?? null),
  meals: z.boolean().nullable().optional().transform((v) => v ?? null),
  salaryPublic: z.boolean().default(false),
  eligibility: jobFields.eligibility.default("both"),
  deadline: day.optional().or(z.literal("")).transform((v) => (v ? v : null)),
  description: opt(5000),
  publicationStatus: z.enum(["draft", "published"]).default("draft"),
})
  .refine(salaryRule, { message: "the minimum salary is above the maximum", path: ["salaryMin"] })
  .refine((v) => (v.salaryMin == null && v.salaryMax == null) || v.currency, { message: "choose a currency for the salary", path: ["currency"] });

const patchJob = z.strictObject({
  version: z.number().int().positive(),
  title: jobFields.title.optional(),
  titleAr: nullableOpt(200),
  country: Country.optional(),
  city: nullableOpt(120),
  positions: jobFields.positions.optional(),
  salaryMin: money.nullable().optional(),
  salaryMax: money.nullable().optional(),
  currency: Currency.nullable().optional().or(z.literal("").transform(() => null)),
  grossNet: jobFields.grossNet.nullable().optional(),
  hoursPerWeek: jobFields.hoursPerWeek.nullable().optional(),
  accommodation: z.boolean().nullable().optional(),
  meals: z.boolean().nullable().optional(),
  salaryPublic: z.boolean().optional(),
  eligibility: jobFields.eligibility.optional(),
  deadline: day.nullable().optional().or(z.literal("").transform(() => null)),
  description: nullableOpt(5000),
  publicationStatus: PubStatus.optional(),
  archived: z.boolean().optional(),
}).refine(salaryRule, { message: "the minimum salary is above the maximum", path: ["salaryMin"] });

const jobList = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().max(200).optional(),
  status: PubStatus.optional(),
  country: Country.optional(),
  employerId: z.uuid().optional(),
  q: z.string().trim().min(1).max(100).optional(),
});

const createApp = z.strictObject({
  candidateId: z.uuid(),
  jobId: z.uuid(),
  isPrimary: z.boolean().default(false),
  notes: opt(2000),
});
const patchApp = z.strictObject({
  version: z.number().int().positive(),
  status: AppStatus.exclude(["draft"]).optional(),
  employerResponse: Response.optional(),
  decisionReason: nullableOpt(1000),
  isPrimary: z.boolean().optional(),
  notes: nullableOpt(2000),
}).refine((v) => v.employerResponse !== "rejected" || v.decisionReason, { message: "give the reason for the rejection", path: ["decisionReason"] });
const appList = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
  candidateId: z.uuid().optional(),
  jobId: z.uuid().optional(),
  employerId: z.uuid().optional(),
  status: AppStatus.optional(),
});
const idParam = z.strictObject({ id: z.uuid() });
const cursorShape = z.tuple([z.string().max(64), z.uuid()]);

const JCOLS = ["id", "legal_entity_id", "employer_id", "title", "title_ar", "country", "city", "positions", "salary_min", "salary_max",
  "currency", "gross_net", "hours_per_week", "accommodation", "meals", "eligibility", "deadline", "description", "publication_status",
  "salary_public", "published_at", "department_id", "creator_user_id", "owner_user_id", "assignee_user_id", "archived_at", "created_at", "updated_at", "version"];
const ACOLS = ["id", "legal_entity_id", "candidate_id", "job_id", "employer_id", "status", "employer_response", "submitted_at", "submitted_by",
  "decision_reason", "is_primary", "notes", "creator_user_id", "created_at", "updated_at", "version"];
const cols = (alias: string, list: string[]) => list.map((c) => `${alias}.${c}`).join(", ");

type Row = Record<string, any>;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const dateOnly = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : (v as string | null));
export const toJob = (r: Row) => ({
  id: r.id, legalEntityId: r.legal_entity_id, employerId: r.employer_id, title: r.title, titleAr: r.title_ar, country: r.country,
  city: r.city, positions: r.positions, salaryMin: num(r.salary_min), salaryMax: num(r.salary_max), currency: r.currency,
  grossNet: r.gross_net, hoursPerWeek: r.hours_per_week, accommodation: r.accommodation, meals: r.meals, salaryPublic: r.salary_public, eligibility: r.eligibility,
  deadline: dateOnly(r.deadline), description: r.description, publicationStatus: r.publication_status, publishedAt: r.published_at,
  departmentId: r.department_id, creatorUserId: r.creator_user_id, archivedAt: r.archived_at, createdAt: r.created_at,
  updatedAt: r.updated_at, version: r.version,
  ...(r.employer_name !== undefined ? { employerName: r.employer_name } : {}),
  ...(r.submitted_count !== undefined ? { submittedCount: Number(r.submitted_count) } : {}),
});
export const toApplication = (r: Row) => ({
  id: r.id, legalEntityId: r.legal_entity_id, candidateId: r.candidate_id, jobId: r.job_id, employerId: r.employer_id,
  status: r.status, employerResponse: r.employer_response, submittedAt: r.submitted_at, submittedBy: r.submitted_by,
  decisionReason: r.decision_reason, isPrimary: r.is_primary, notes: r.notes, creatorUserId: r.creator_user_id,
  createdAt: r.created_at, updatedAt: r.updated_at, version: r.version,
  // Names come through LEFT JOINs that row-level security filters: a record you cannot see shows as null.
  candidate: r.c_file_no !== undefined ? (r.c_file_no === null ? null : { fileNo: r.c_file_no, givenNames: r.c_given, familyName: r.c_family }) : undefined,
  jobTitle: r.j_title !== undefined ? r.j_title : undefined,
  employerName: r.e_name !== undefined ? r.e_name : undefined,
});

const encodeCursor = (ts: string, id: string) => Buffer.from(JSON.stringify([ts, id])).toString("base64url");
const decodeCursor = (raw: string) => {
  try { return cursorShape.parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8"))); }
  catch { throw new HttpError(422, "validation.failed", "The cursor is invalid."); }
};

const conflictOr = async (db: PoolClient, table: string, id: string, version: number, what: string): Promise<never> => {
  const cur = (await db.query(`SELECT version FROM ${table} WHERE id=$1`, [id])).rows[0];
  if (!cur) throw notFound(what);
  if (cur.version !== version) {
    throw new HttpError(409, "conflict.version", "This record was changed by someone else. Reload and try again.", { currentVersion: cur.version });
  }
  throw new HttpError(403, "auth.forbidden", `You do not have permission to change this ${what.toLowerCase()}.`);
};

const APP_SELECT = `SELECT ${cols("a", ACOLS)}, a.created_at::text AS cursor_ts,
    c.file_no AS c_file_no, c.given_names AS c_given, c.family_name AS c_family, j.title AS j_title, e.name AS e_name
  FROM employer_applications a
  LEFT JOIN candidates c ON c.id = a.candidate_id
  LEFT JOIN jobs j ON j.id = a.job_id
  LEFT JOIN employers e ON e.id = a.employer_id`;

export function registerJobRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  // ---- jobs ------------------------------------------------------------------------------------------------------
  app.post("/api/v1/jobs", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(createJob, req.body);
    const key = requireIdemKey(req.headers["idempotency-key"]);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const e = (await db.query("SELECT legal_entity_id FROM employers WHERE id=$1 AND archived_at IS NULL", [b.employerId])).rows[0];
      if (!e) throw notFound("Employer");
      return idempotent(db, ctx.userId, "POST /jobs", key, sha256Hex(JSON.stringify(b)), async () => {
        const r = await db.query(
          `INSERT INTO jobs (legal_entity_id, employer_id, title, title_ar, country, city, positions, salary_min, salary_max, currency, gross_net,
             hours_per_week, accommodation, meals, eligibility, deadline, description, publication_status, creator_user_id, owner_user_id, assignee_user_id, salary_public)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$19,$19,$20) RETURNING ${JCOLS.join(", ")}`,
          [e.legal_entity_id, b.employerId, b.title, b.titleAr, b.country, b.city, b.positions, b.salaryMin, b.salaryMax, b.currency, b.grossNet,
            b.hoursPerWeek, b.accommodation, b.meals, b.eligibility, b.deadline, b.description, b.publicationStatus, ctx.userId, b.salaryPublic],
        );
        await audit(db, ctx.userId, "job.created", "job", r.rows[0].id, { employerId: b.employerId, status: b.publicationStatus }, req.id);
        return { status: 201, body: toJob(r.rows[0]) };
      });
    });
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });

  app.get("/api/v1/jobs", async (req) => {
    const ctx = guard(req);
    const q = parse(jobList, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const where = ["j.archived_at IS NULL"];
      const params: unknown[] = [];
      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
      if (q.status) where.push(`j.publication_status = ${p(q.status)}`);
      if (q.country) where.push(`j.country = ${p(q.country)}`);
      if (q.employerId) where.push(`j.employer_id = ${p(q.employerId)}`);
      if (q.q) { const n = p(`%${escapeLike(q.q)}%`); where.push(`(j.title ILIKE ${n} ESCAPE '\\' OR j.title_ar ILIKE ${n} ESCAPE '\\' OR j.city ILIKE ${n} ESCAPE '\\')`); }
      const total = Number((await db.query(`SELECT count(*) AS n FROM jobs j WHERE ${where.join(" AND ")}`, params)).rows[0].n);
      if (q.cursor) { const c = decodeCursor(q.cursor); where.push(`(j.created_at, j.id) < (${p(c[0])}::timestamptz, ${p(c[1])}::uuid)`); }
      const rows = (await db.query(
        `SELECT ${cols("j", JCOLS)}, j.created_at::text AS cursor_ts, e.name AS employer_name,
                (SELECT count(*) FROM employer_applications a WHERE a.job_id = j.id AND a.submitted_at IS NOT NULL) AS submitted_count
           FROM jobs j LEFT JOIN employers e ON e.id = j.employer_id
          WHERE ${where.join(" AND ")} ORDER BY j.created_at DESC, j.id DESC LIMIT ${p(q.limit + 1)}`, params)).rows;
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return { items: page.map(toJob), total, nextCursor: rows.length > q.limit && last ? encodeCursor(last.cursor_ts, last.id) : null };
    });
  });

  app.get("/api/v1/jobs/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const r = (await db.query(
        `SELECT ${cols("j", JCOLS)}, e.name AS employer_name,
                (SELECT count(*) FROM employer_applications a WHERE a.job_id = j.id AND a.submitted_at IS NOT NULL) AS submitted_count
           FROM jobs j LEFT JOIN employers e ON e.id = j.employer_id WHERE j.id=$1`, [id])).rows[0];
      if (!r) throw notFound("Job");
      return toJob(r);
    });
  });

  app.patch("/api/v1/jobs/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const { version, archived, ...changes } = parse(patchJob, req.body);
    const params: unknown[] = [id, version];
    const sets = setClause(changes, {
      title: "title", titleAr: "title_ar", country: "country", city: "city", positions: "positions", salaryMin: "salary_min",
      salaryMax: "salary_max", currency: "currency", grossNet: "gross_net", hoursPerWeek: "hours_per_week", accommodation: "accommodation",
      meals: "meals", salaryPublic: "salary_public", eligibility: "eligibility", deadline: "deadline", description: "description", publicationStatus: "publication_status",
    }, params);
    if (archived !== undefined) sets.push(archived ? "archived_at = now()" : "archived_at = NULL");
    if (sets.length === 0) throw new HttpError(422, "validation.failed", "Nothing to update.");
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const r = await db.query(
        `UPDATE jobs SET ${sets.join(", ")} WHERE id=$1 AND version=$2 ${archived === false ? "" : "AND archived_at IS NULL"} RETURNING ${JCOLS.join(", ")}`, params);
      if (!r.rows[0]) return conflictOr(db, "jobs", id, version, "Job");
      const fields = [...Object.keys(changes).filter((k) => (changes as Record<string, unknown>)[k] !== undefined), ...(archived !== undefined ? ["archived"] : [])];
      await audit(db, ctx.userId, archived ? "job.archived" : archived === false ? "job.restored" : "job.updated", "job", id,
        { fields, ...(changes.publicationStatus ? { status: changes.publicationStatus } : {}) }, req.id);
      return toJob(r.rows[0]);
    });
  });

  // ---- applications ----------------------------------------------------------------------------------------------
  app.post("/api/v1/applications", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(createApp, req.body);
    const key = requireIdemKey(req.headers["idempotency-key"]);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      // Both must be visible to the caller; a hidden record answers 404 exactly like a missing one.
      const c = (await db.query("SELECT legal_entity_id FROM candidates WHERE id=$1 AND archived_at IS NULL", [b.candidateId])).rows[0];
      if (!c) throw notFound("Candidate");
      const j = (await db.query("SELECT id FROM jobs WHERE id=$1 AND archived_at IS NULL", [b.jobId])).rows[0];
      if (!j) throw notFound("Job");
      return idempotent(db, ctx.userId, "POST /applications", key, sha256Hex(JSON.stringify(b)), async () => {
        if (b.isPrimary) await db.query("UPDATE employer_applications SET is_primary=false WHERE candidate_id=$1 AND is_primary", [b.candidateId]);
        const r = await db.query(
          `INSERT INTO employer_applications (legal_entity_id, candidate_id, job_id, employer_id, is_primary, notes, creator_user_id, owner_user_id, assignee_user_id)
           SELECT $1, $2, $3, j.employer_id, $4, $5, $6, $6, $6 FROM jobs j WHERE j.id = $3
           RETURNING id`,
          [c.legal_entity_id, b.candidateId, b.jobId, b.isPrimary, b.notes, ctx.userId],
        );
        const id = r.rows[0].id;
        await audit(db, ctx.userId, "application.created", "application", id, { candidateId: b.candidateId, jobId: b.jobId }, req.id);
        const row = (await db.query(`${APP_SELECT} WHERE a.id=$1`, [id])).rows[0];
        return { status: 201, body: toApplication(row) };
      });
    });
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });

  app.get("/api/v1/applications", async (req) => {
    const ctx = guard(req);
    const q = parse(appList, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const where: string[] = ["true"];
      const params: unknown[] = [];
      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
      if (q.candidateId) where.push(`a.candidate_id = ${p(q.candidateId)}`);
      if (q.jobId) where.push(`a.job_id = ${p(q.jobId)}`);
      if (q.employerId) where.push(`a.employer_id = ${p(q.employerId)}`);
      if (q.status) where.push(`a.status = ${p(q.status)}`);
      const total = Number((await db.query(`SELECT count(*) AS n FROM employer_applications a WHERE ${where.join(" AND ")}`, params)).rows[0].n);
      if (q.cursor) { const c = decodeCursor(q.cursor); where.push(`(a.created_at, a.id) < (${p(c[0])}::timestamptz, ${p(c[1])}::uuid)`); }
      const rows = (await db.query(`${APP_SELECT} WHERE ${where.join(" AND ")} ORDER BY a.created_at DESC, a.id DESC LIMIT ${p(q.limit + 1)}`, params)).rows;
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return { items: page.map(toApplication), total, nextCursor: rows.length > q.limit && last ? encodeCursor(last.cursor_ts, last.id) : null };
    });
  });

  app.patch("/api/v1/applications/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const { version, ...changes } = parse(patchApp, req.body);
    const params: unknown[] = [id, version];
    const sets = setClause(changes, {
      status: "status", employerResponse: "employer_response", decisionReason: "decision_reason", isPrimary: "is_primary", notes: "notes",
    }, params);
    if (sets.length === 0) throw new HttpError(422, "validation.failed", "Nothing to update.");
    return withActor(deps.appPool, ctx.userId, async (db) => {
      if (changes.isPrimary) {
        const cand = (await db.query("SELECT candidate_id FROM employer_applications WHERE id=$1", [id])).rows[0];
        if (cand) await db.query("UPDATE employer_applications SET is_primary=false WHERE candidate_id=$1 AND id<>$2 AND is_primary", [cand.candidate_id, id]);
      }
      const r = await db.query(`UPDATE employer_applications SET ${sets.join(", ")} WHERE id=$1 AND version=$2 RETURNING id`, params);
      if (!r.rows[0]) return conflictOr(db, "employer_applications", id, version, "Application");
      const action = changes.status ? `application.${changes.status}` : changes.employerResponse ? "application.employer_response" : "application.updated";
      await audit(db, ctx.userId, action, "application", id,
        { fields: Object.keys(changes).filter((k) => (changes as Record<string, unknown>)[k] !== undefined), ...(changes.employerResponse ? { response: changes.employerResponse } : {}) }, req.id);
      return toApplication((await db.query(`${APP_SELECT} WHERE a.id=$1`, [id])).rows[0]);
    });
  });
}
