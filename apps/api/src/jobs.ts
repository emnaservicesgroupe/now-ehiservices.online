import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { idempotent } from "./idempotency";
import { sha256Hex } from "./security";
import type { AuthContext } from "./auth";

// Job orders per employer (migration 0009). Queries run as gb_app inside withActor(), so row-level security decides
// visibility (job:view + sight of the employer). Archive, never delete.

const PubStatus = z.enum(["draft", "published", "paused", "filled", "expired"]);
const Country = z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "use a 2-letter country code");
const Currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "use a 3-letter currency code");
const Title = z.string().trim().min(2).max(120);
const money = z.number().min(0).max(9_999_999_999);
const day = z.iso.date();
const nullStr = (max: number) => z.string().trim().max(max).nullish().transform((v) => (v === undefined ? undefined : v || null));

const fields = {
  title: Title,
  titleAr: nullStr(120),
  country: Country,
  city: nullStr(120),
  positions: z.number().int().min(1).max(10_000),
  salaryMin: money.nullish(),
  salaryMax: money.nullish(),
  currency: Currency.nullish().or(z.literal("").transform(() => null)),
  grossNet: z.enum(["gross", "net"]).nullish(),
  hoursPerWeek: z.number().int().min(1).max(84).nullish(),
  accommodation: z.boolean().nullish(),
  meals: z.boolean().nullish(),
  eligibility: z.enum(["inside", "outside", "both"]),
  deadline: day.nullish().or(z.literal("").transform(() => null)),
  description: nullStr(5000),
  salaryPublic: z.boolean(),
};
type Salary = { salaryMin?: number | null | undefined; salaryMax?: number | null | undefined; currency?: string | null | undefined };
const salaryOk = (v: Salary) => v.salaryMin == null || v.salaryMax == null || v.salaryMin <= v.salaryMax;
const currencyOk = (v: Salary) => (v.salaryMin == null && v.salaryMax == null) || !!v.currency;

const createJob = z.strictObject({
  employerId: z.uuid(), ...fields,
  positions: fields.positions.default(1), eligibility: fields.eligibility.default("both"), salaryPublic: fields.salaryPublic.default(false),
  publicationStatus: z.enum(["draft", "published"]).default("draft"),
})
  .refine(salaryOk, { message: "the minimum salary is above the maximum", path: ["salaryMin"] })
  .refine(currencyOk, { message: "choose a currency for the salary", path: ["currency"] });
const patchJob = z.strictObject({
  version: z.number().int().positive(),
  title: fields.title.optional(), titleAr: fields.titleAr, country: fields.country.optional(), city: fields.city,
  positions: fields.positions.optional(), salaryMin: fields.salaryMin, salaryMax: fields.salaryMax, currency: fields.currency,
  grossNet: fields.grossNet, hoursPerWeek: fields.hoursPerWeek, accommodation: fields.accommodation, meals: fields.meals,
  eligibility: fields.eligibility.optional(), deadline: fields.deadline, description: fields.description,
  salaryPublic: fields.salaryPublic.optional(), publicationStatus: PubStatus.optional(), archived: z.boolean().optional(),
}).refine(salaryOk, { message: "the minimum salary is above the maximum", path: ["salaryMin"] });
const jobList = z.strictObject({
  q: z.string().trim().min(1).max(100).optional(),
  status: PubStatus.optional(),
  employerId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
const idParam = z.strictObject({ id: z.uuid() });

type Row = Record<string, any>;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
export const toJob = (r: Row) => ({
  id: r.id, legalEntityId: r.legal_entity_id, employerId: r.employer_id, employerName: r.employer_name ?? null,
  title: r.title, titleAr: r.title_ar, country: r.country, city: r.city, positions: r.positions,
  salaryMin: num(r.salary_min), salaryMax: num(r.salary_max), currency: r.currency, grossNet: r.gross_net,
  hoursPerWeek: r.hours_per_week, accommodation: r.accommodation, meals: r.meals, eligibility: r.eligibility,
  deadline: r.deadline_text ?? null, description: r.description, publicationStatus: r.publication_status,
  publishedAt: r.published_at, salaryPublic: r.salary_public, archivedAt: r.archived_at,
  applicationCount: r.application_count === undefined ? undefined : Number(r.application_count),
  createdAt: r.created_at, updatedAt: r.updated_at, version: r.version,
});
const SELECT = `SELECT j.*, j.deadline::text AS deadline_text,
    (SELECT e.name FROM employers e WHERE e.id = j.employer_id) AS employer_name,
    (SELECT count(*) FROM employer_applications a WHERE a.job_id = j.id) AS application_count
  FROM jobs j`;

// API field → column (only columns gb_app may update; see the GRANT in migration 0009)
const COLS: Record<string, string> = {
  title: "title", titleAr: "title_ar", country: "country", city: "city", positions: "positions", salaryMin: "salary_min",
  salaryMax: "salary_max", currency: "currency", grossNet: "gross_net", hoursPerWeek: "hours_per_week", accommodation: "accommodation",
  meals: "meals", eligibility: "eligibility", deadline: "deadline", description: "description", salaryPublic: "salary_public",
  publicationStatus: "publication_status",
};

const audit = (db: PoolClient, actor: string, action: string, subject: string, detail: Record<string, unknown>, requestId: string) =>
  db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,$2,'job',$3,$4,$5)",
    [actor, action, subject, JSON.stringify(detail), requestId]);
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => "\\" + c);
function requireKey(req: { headers: Record<string, unknown> }): string {
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
    throw new HttpError(422, "idempotency.key_required", "An Idempotency-Key header (8-128 URL-safe characters) is required.");
  }
  return key;
}
const salaryViolation = (e: any) => {
  if (e.code === "23514") throw new HttpError(422, "validation.failed", "Please check the salary range and currency.", {
    issues: [{ path: "salaryMin", message: "the salary range or currency is invalid" }],
  });
  throw e;
};

export function registerJobRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  app.post("/api/v1/jobs", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(createJob, req.body);
    const key = requireKey(req as any);
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, "POST /jobs", key, sha256Hex(JSON.stringify(b)), async () => {
        const emp = (await db.query("SELECT legal_entity_id, status FROM employers WHERE id=$1", [b.employerId])).rows[0];
        if (!emp) throw notFound("Employer");
        if (emp.status !== "active") throw new HttpError(422, "workflow.employer_inactive", "This employer is not active.");
        const r = await db.query(
          `INSERT INTO jobs (legal_entity_id, employer_id, title, title_ar, country, city, positions, salary_min, salary_max, currency, gross_net,
             hours_per_week, accommodation, meals, eligibility, deadline, description, publication_status, salary_public, creator_user_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
          [emp.legal_entity_id, b.employerId, b.title, b.titleAr ?? null, b.country, b.city ?? null, b.positions, b.salaryMin ?? null,
            b.salaryMax ?? null, b.currency ?? null, b.grossNet ?? null, b.hoursPerWeek ?? null, b.accommodation ?? null, b.meals ?? null,
            b.eligibility, b.deadline ?? null, b.description ?? null, b.publicationStatus, b.salaryPublic, ctx.userId],
        ).catch(salaryViolation);
        await audit(db, ctx.userId, "job.created", r.rows[0].id, { employerId: b.employerId, status: b.publicationStatus }, req.id);
        const row = (await db.query(`${SELECT} WHERE j.id=$1`, [r.rows[0].id])).rows[0];
        return { status: 201, body: toJob(row) };
      }),
    );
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
      if (q.employerId) where.push(`j.employer_id = ${p(q.employerId)}`);
      if (q.q) { const like = p(`%${escapeLike(q.q)}%`); where.push(`(j.title ILIKE ${like} ESCAPE '\\' OR j.title_ar ILIKE ${like} ESCAPE '\\' OR j.city ILIKE ${like} ESCAPE '\\')`); }
      const w = `WHERE ${where.join(" AND ")}`;
      const total = Number((await db.query(`SELECT count(*) AS n FROM jobs j ${w}`, params)).rows[0].n);
      const rows = (await db.query(`${SELECT} ${w} ORDER BY j.created_at DESC, j.id DESC LIMIT ${p(q.limit)}`, params)).rows;
      return { items: rows.map(toJob), total };
    });
  });

  app.get("/api/v1/jobs/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const row = (await db.query(`${SELECT} WHERE j.id=$1`, [id])).rows[0];
      if (!row) throw notFound("Job"); // hidden and unknown look the same
      return toJob(row);
    });
  });

  app.patch("/api/v1/jobs/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const { version, archived, ...ch } = parse(patchJob, req.body);
    const sets: string[] = [];
    const params: unknown[] = [id, version];
    for (const [k, v] of Object.entries(ch)) {
      if (v === undefined) continue;
      params.push(v);
      sets.push(`${COLS[k]} = $${params.length}`);
    }
    if (archived !== undefined) sets.push(archived ? "archived_at = coalesce(archived_at, now())" : "archived_at = NULL");
    if (!sets.length) throw new HttpError(422, "validation.failed", "Nothing to update.");
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const r = await db.query(`UPDATE jobs SET ${sets.join(", ")} WHERE id=$1 AND version=$2 RETURNING id`, params).catch(salaryViolation);
      if (r.rows[0]) {
        await audit(db, ctx.userId, archived ? "job.archived" : "job.updated", id, { fields: [...Object.keys(ch).filter((k) => (ch as any)[k] !== undefined), ...(archived !== undefined ? ["archived"] : [])] }, req.id);
        return toJob((await db.query(`${SELECT} WHERE j.id=$1`, [id])).rows[0]);
      }
      const cur = (await db.query("SELECT version FROM jobs WHERE id=$1", [id])).rows[0];
      if (!cur) throw notFound("Job");
      if (cur.version !== version) throw new HttpError(409, "conflict.version", "This record was changed by someone else.", { currentVersion: cur.version });
      throw new HttpError(403, "auth.forbidden", "You do not have permission to change this job.");
    });
  });
}
