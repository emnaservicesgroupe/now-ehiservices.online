import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { ACCEPTED_OR_LATER, APPLICATION_STATUSES, REASON_REQUIRED, TRANSITIONS, canTransition, type ApplicationStatus } from "@globe-bridge/workflows";
import { HttpError, notFound, parse } from "./errors";
import { idempotent } from "./idempotency";
import { sha256Hex } from "./security";
import type { AuthContext } from "./auth";

// Employers and employer applications. Visibility of applications is derived from candidate visibility inside PostgreSQL
// (RLS); legal transitions, reasons and the append-only history are enforced by triggers. This file adds friendly errors only.

const Status = z.enum(APPLICATION_STATUSES);
const Name = z.string().trim().min(2).max(160);
const Country = z.string().trim().min(2).max(80);
const Position = z.string().trim().min(2).max(120);
const Text = z.string().trim().max(1000);

const employerCreate = z.strictObject({ legalEntityId: z.uuid(), name: Name, country: Country.nullish() });
const employerPatch = z.strictObject({
  version: z.number().int().positive(), name: Name.optional(), country: Country.nullable().optional(), status: z.enum(["active", "inactive"]).optional(),
});
const employerList = z.strictObject({ q: z.string().trim().min(1).max(100).optional(), status: z.enum(["active", "inactive"]).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) });
const applyBody = z.strictObject({ employerId: z.uuid(), position: Position.optional(), jobId: z.uuid().optional() })
  .refine((b) => b.position || b.jobId, { message: "give a position or choose a job", path: ["position"] });
const transitionBody = z.strictObject({ version: z.number().int().positive(), status: Status, reason: Text.optional(), note: Text.optional() });
const correctBody = z.strictObject({ version: z.number().int().positive(), status: Status, reason: Text.min(3), note: Text.optional() });
const primaryBody = z.strictObject({ version: z.number().int().positive() });
const idParam = z.strictObject({ id: z.uuid() });

type Row = Record<string, any>;
const toEmployer = (r: Row) => ({ id: r.id, legalEntityId: r.legal_entity_id, name: r.name, country: r.country, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at, version: r.version });
const toApplication = (r: Row) => ({
  id: r.id, candidateId: r.candidate_id, employerId: r.employer_id, employerName: r.employer_name ?? null, position: r.position, jobId: r.job_id ?? null,
  status: r.status as ApplicationStatus, isPrimary: r.is_primary, submittedBy: r.submitted_by, submittedByName: r.submitted_by_name ?? null,
  submittedAt: r.submitted_at, statusChangedAt: r.status_changed_at, version: r.version,
  nextStatuses: TRANSITIONS[r.status as ApplicationStatus],
});
const APP_SELECT = `a.id, a.candidate_id, a.employer_id, a.job_id, a.position, a.status, a.is_primary, a.submitted_by, a.submitted_at, a.status_changed_at, a.version,
  (SELECT e.name FROM employers e WHERE e.id = a.employer_id) AS employer_name,
  (SELECT u.display_name FROM users u WHERE u.id = a.submitted_by) AS submitted_by_name`;

const audit = (db: PoolClient, actor: string, action: string, type: string, subject: string, detail: Record<string, unknown>, requestId: string) =>
  db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,$2,$3,$4,$5,$6)", [actor, action, type, subject, JSON.stringify(detail), requestId]);

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => "\\" + c);

/** An UPDATE that touched no row is either a lost race (someone changed it first) or a permission refusal: tell them apart. */
async function lostUpdate(db: PoolClient, id: string, sentVersion: number, what: string): Promise<HttpError> {
  const cur = (await db.query("SELECT version FROM employer_applications WHERE id=$1", [id])).rows[0] as { version: number } | undefined;
  if (!cur) return notFound("Application");
  if (cur.version !== sentVersion) return new HttpError(409, "conflict.version", "This application was changed by someone else.", { currentVersion: cur.version });
  return new HttpError(403, "auth.forbidden", `You do not have permission to ${what}.`);
}

function requireKey(req: { headers: Record<string, unknown> }): string {
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
    throw new HttpError(422, "idempotency.key_required", "An Idempotency-Key header (8-128 URL-safe characters) is required.");
  }
  return key;
}

export function registerRecruitmentRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  // ================================================================== employers
  app.post("/api/v1/employers", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(employerCreate, req.body);
    const key = requireKey(req as any);
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, "POST /employers", key, sha256Hex(JSON.stringify(b)), async () => {
        const r = await db.query(
          "INSERT INTO employers (legal_entity_id, name, country, creator_user_id) VALUES ($1,$2,$3,$4) RETURNING *",
          [b.legalEntityId, b.name, b.country ?? null, ctx.userId],
        ).catch((e) => { if (e.code === "23505") throw new HttpError(409, "conflict.duplicate_employer", "An employer with this name already exists."); throw e; });
        await audit(db, ctx.userId, "employer.created", "employer", r.rows[0].id, { name: b.name }, req.id);
        return { status: 201, body: toEmployer(r.rows[0]) };
      }),
    );
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });

  app.get("/api/v1/employers", async (req) => {
    const ctx = guard(req);
    const q = parse(employerList, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const where: string[] = [];
      const params: unknown[] = [];
      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
      if (q.status) where.push(`status = ${p(q.status)}`);
      if (q.q) where.push(`name ILIKE ${p(`%${escapeLike(q.q)}%`)} ESCAPE '\\'`);
      const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const total = Number((await db.query(`SELECT count(*) AS n FROM employers ${w}`, params)).rows[0].n);
      const rows = (await db.query(`SELECT * FROM employers ${w} ORDER BY lower(name), id LIMIT ${p(q.limit)}`, params)).rows;
      return { items: rows.map(toEmployer), total };
    });
  });

  app.patch("/api/v1/employers/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const { version, ...ch } = parse(employerPatch, req.body);
    const cols: Record<string, string> = { name: "name", country: "country", status: "status" };
    const sets: string[] = [];
    const params: unknown[] = [id, version];
    for (const [k, v] of Object.entries(ch)) { if (v === undefined) continue; params.push(v); sets.push(`${cols[k]} = $${params.length}`); }
    if (!sets.length) throw new HttpError(422, "validation.failed", "Nothing to update.");
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const r = await db.query(`UPDATE employers SET ${sets.join(", ")} WHERE id=$1 AND version=$2 RETURNING *`, params)
        .catch((e) => { if (e.code === "23505") throw new HttpError(409, "conflict.duplicate_employer", "An employer with this name already exists."); throw e; });
      if (r.rows[0]) { await audit(db, ctx.userId, "employer.updated", "employer", id, { fields: Object.keys(ch) }, req.id); return toEmployer(r.rows[0]); }
      const cur = (await db.query("SELECT version FROM employers WHERE id=$1", [id])).rows[0];
      if (!cur) throw notFound("Employer");
      if (cur.version !== version) throw new HttpError(409, "conflict.version", "This record was changed by someone else.", { currentVersion: cur.version });
      throw new HttpError(403, "auth.forbidden", "You do not have permission to change this employer.");
    });
  });

  // ================================================================== applications
  app.post("/api/v1/candidates/:id/applications", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(applyBody, req.body);
    const key = requireKey(req as any);
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, `POST /candidates/${id}/applications`, key, sha256Hex(JSON.stringify(b)), async () => {
        const cand = (await db.query("SELECT id, legal_entity_id FROM candidates WHERE id=$1 AND archived_at IS NULL", [id])).rows[0];
        if (!cand) throw notFound("Candidate");
        const emp = (await db.query("SELECT id, status FROM employers WHERE id=$1", [b.employerId])).rows[0];
        if (!emp) throw notFound("Employer");
        if (emp.status !== "active") throw new HttpError(422, "workflow.employer_inactive", "This employer is not active.");
        let position = b.position;
        if (b.jobId) {
          const job = (await db.query("SELECT title, employer_id FROM jobs WHERE id=$1 AND archived_at IS NULL", [b.jobId])).rows[0];
          if (!job || job.employer_id !== b.employerId) throw notFound("Job");
          position ??= job.title;
        }
        const r = await db.query(
          "INSERT INTO employer_applications (legal_entity_id, candidate_id, employer_id, position, submitted_by, job_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
          [cand.legal_entity_id, id, b.employerId, position, ctx.userId, b.jobId ?? null],
        ).catch((e) => {
          if (e.code === "23505") throw new HttpError(409, "conflict.duplicate_application", "This candidate has already been submitted to this employer for this position.");
          if (e.code === "P0001" && e.hint === "rule.job_closed") throw new HttpError(409, "rule.job_closed", "This job is not open for applications.");
          throw e;
        });
        await audit(db, ctx.userId, "application.submitted", "application", r.rows[0].id, { candidateId: id, employerId: b.employerId, position, jobId: b.jobId ?? null }, req.id);
        const row = (await db.query(`SELECT ${APP_SELECT} FROM employer_applications a WHERE a.id=$1`, [r.rows[0].id])).rows[0];
        return { status: 201, body: toApplication(row) };
      }),
    );
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });

  app.get("/api/v1/candidates/:id/applications", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      if (!(await db.query("SELECT 1 FROM candidates WHERE id=$1", [id])).rowCount) throw notFound("Candidate");
      const rows = (await db.query(`SELECT ${APP_SELECT} FROM employer_applications a WHERE a.candidate_id=$1 ORDER BY a.is_primary DESC, a.submitted_at DESC, a.id`, [id])).rows;
      return { items: rows.map(toApplication) };
    });
  });

  /** Shared by ordinary transitions and owner corrections. Friendly 4xx first; PostgreSQL triggers remain the real gate. */
  async function changeStatus(req: any, mode: "transition" | "correction") {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = mode === "transition" ? parse(transitionBody, req.body) : parse(correctBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const cur = (await db.query("SELECT status, version FROM employer_applications WHERE id=$1", [id])).rows[0];
      if (!cur) throw notFound("Application");
      if (cur.version !== b.version) throw new HttpError(409, "conflict.version", "This application was changed by someone else.", { currentVersion: cur.version });
      if (cur.status === b.status) throw new HttpError(422, "workflow.no_change", "The application already has this status.");
      if (mode === "transition") {
        if (!canTransition(cur.status, b.status)) {
          throw new HttpError(422, "workflow.invalid_transition", "This status change is not allowed from the current status.", { from: cur.status, to: b.status, allowed: TRANSITIONS[cur.status as ApplicationStatus] });
        }
        if (REASON_REQUIRED.has(b.status) && !b.reason) {
          throw new HttpError(422, "workflow.reason_required", "A reason is required for this status.");
        }
      }
      await db.query("SELECT set_config('app.status_reason', $1, true), set_config('app.status_note', $2, true), set_config('app.status_correction', $3, true)",
        [b.reason ?? "", b.note ?? "", mode === "correction" ? "on" : "off"]);
      const r = await db.query("UPDATE employer_applications SET status=$3 WHERE id=$1 AND version=$2 RETURNING id", [id, b.version, b.status]);
      if (!r.rowCount) throw await lostUpdate(db, id, b.version, "change this application");
      await audit(db, ctx.userId, mode === "correction" ? "application.status_corrected" : "application.status_changed", "application", id, { from: cur.status, to: b.status }, req.id);
      const row = (await db.query(`SELECT ${APP_SELECT} FROM employer_applications a WHERE a.id=$1`, [id])).rows[0];
      return toApplication(row);
    });
  }
  app.post("/api/v1/applications/:id/transition", (req) => changeStatus(req, "transition"));
  app.post("/api/v1/applications/:id/correct", (req) => changeStatus(req, "correction"));

  app.post("/api/v1/applications/:id/primary", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(primaryBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const cur = (await db.query("SELECT candidate_id, status, version FROM employer_applications WHERE id=$1", [id])).rows[0];
      if (!cur) throw notFound("Application");
      if (cur.version !== b.version) throw new HttpError(409, "conflict.version", "This application was changed by someone else.", { currentVersion: cur.version });
      if (!ACCEPTED_OR_LATER.has(cur.status)) throw new HttpError(422, "workflow.primary_requires_accepted", "Only an accepted application (or one further along: contract, visa, travel) can be the primary one.");
      await db.query("UPDATE employer_applications SET is_primary=false WHERE candidate_id=$1 AND is_primary AND id<>$2", [cur.candidate_id, id]);
      const r = await db.query("UPDATE employer_applications SET is_primary=true WHERE id=$1 AND version=$2 RETURNING id", [id, b.version]);
      if (!r.rowCount) throw await lostUpdate(db, id, b.version, "choose the primary application");
      await audit(db, ctx.userId, "application.primary_set", "application", id, { candidateId: cur.candidate_id }, req.id);
      return toApplication((await db.query(`SELECT ${APP_SELECT} FROM employer_applications a WHERE a.id=$1`, [id])).rows[0]);
    });
  });

  app.get("/api/v1/applications/:id/history", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      if (!(await db.query("SELECT 1 FROM employer_applications WHERE id=$1", [id])).rowCount) throw notFound("Application");
      const rows = (await db.query(
        `SELECT h.id, h.from_status, h.to_status, h.kind, h.reason, h.note, h.at, h.changed_by_is_owner,
                (SELECT u.display_name FROM users u WHERE u.id = h.changed_by) AS changed_by_name
           FROM application_status_history h WHERE h.application_id=$1 ORDER BY h.id`, [id])).rows;
      return { items: rows.map((r) => ({ id: Number(r.id), from: r.from_status, to: r.to_status, kind: r.kind, reason: r.reason, note: r.note, at: r.at, changedByName: r.changed_by_name, changedByOwner: r.changed_by_is_owner })) };
    });
  });

  /** Counts for the dashboard. Applications and candidates are counted SEPARATELY so one person is never counted twice as a "candidate". */
  app.get("/api/v1/applications/summary", async (req) => {
    const ctx = guard(req);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const by = (await db.query("SELECT status, count(*)::int AS n FROM employer_applications GROUP BY status")).rows;
      const cands = (await db.query("SELECT count(DISTINCT candidate_id)::int AS n FROM employer_applications")).rows[0].n as number;
      const byStatus = Object.fromEntries(APPLICATION_STATUSES.map((s) => [s, 0])) as Record<string, number>;
      for (const r of by) byStatus[r.status] = r.n;
      return { applications: Object.values(byStatus).reduce((a, b) => a + b, 0), candidatesWithApplications: cands, byStatus };
    });
  });

  app.get("/api/v1/applications/transitions", async (req) => { guard(req); return { transitions: TRANSITIONS, reasonRequired: [...REASON_REQUIRED] }; });
}
