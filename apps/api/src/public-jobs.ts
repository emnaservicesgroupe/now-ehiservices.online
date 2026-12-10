import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { notFound, parse } from "./errors";
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => "\\" + c);

// The website's job list (WEB-02). Anonymous, read-only, and only through gb.public_job_rows(), which returns open
// jobs and public columns only: never the employer, never staff data. Salary only where staff made it public.

const listQuery = z.strictObject({
  q: z.string().trim().min(1).max(100).optional(),
  country: z.string().trim().regex(/^[A-Za-z]{2}$/).transform((s) => s.toUpperCase()).optional(),
  page: z.coerce.number().int().min(1).max(500).default(1),
});
const idParam = z.strictObject({ id: z.uuid() });
const PAGE = 20;

type Row = Record<string, any>;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const toPublicJob = (r: Row) => ({
  id: r.id, title: r.title, titleAr: r.title_ar, country: r.country, city: r.city, positions: r.positions,
  salaryMin: num(r.salary_min), salaryMax: num(r.salary_max), currency: r.currency, grossNet: r.gross_net,
  hoursPerWeek: r.hours_per_week, accommodation: r.accommodation, meals: r.meals, eligibility: r.eligibility,
  deadline: r.deadline_text, description: r.description, publishedAt: r.published_at,
});
const SELECT = "SELECT *, deadline::text AS deadline_text FROM gb.public_job_rows";

export function registerPublicJobRoutes(app: FastifyInstance, deps: { appPool: Pool; publicRateLimit: number }) {
  const limit = { config: { rateLimit: { max: deps.publicRateLimit * 10, timeWindow: "1 minute" } } };

  app.get("/api/v1/public/jobs", limit, async (req) => {
    const q = parse(listQuery, req.query);
    const r = await deps.appPool.query(`${SELECT}(NULL, $1, $2, $3, $4)`,
      [q.q ? escapeLike(q.q) : null, q.country ?? null, PAGE, (q.page - 1) * PAGE]);
    const total = r.rows[0] ? Number(r.rows[0].total) : 0;
    return { items: r.rows.map(toPublicJob), total, page: q.page, pageSize: PAGE };
  });

  app.get("/api/v1/public/jobs/countries", limit, async () => {
    const r = await deps.appPool.query("SELECT country, count FROM gb.public_job_countries()");
    return { items: r.rows.map((x) => ({ country: x.country, count: Number(x.count) })) };
  });

  app.get("/api/v1/public/jobs/:id", limit, async (req) => {
    const { id } = parse(idParam, req.params);
    const r = await deps.appPool.query(`${SELECT}($1, NULL, NULL, 1, 0)`, [id]);
    if (!r.rows[0]) throw notFound("Job"); // closed, draft and unknown jobs look the same
    return toPublicJob(r.rows[0]);
  });
}
