import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import type { AuthContext } from "./auth";

// Employer requests for a candidate, the office decision, the one active reservation and access revoke/restore
// (blueprint §09, C07, T19–T21, T25). All writes go through SECURITY DEFINER functions in migration 0016.

const STATES = ["pending", "needs_info", "approved", "rejected", "withdrawn", "revoked"] as const;
const FIELDS = ["name", "professional", "passport", "birth", "contact"] as const;

const idParam = z.strictObject({ id: z.uuid() });
const listQuery = z.strictObject({
  state: z.enum([...STATES, "open"]).optional(),       // "open" = pending + needs_info: the office's action box
  candidateId: z.uuid().optional(),
  employerId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const createBody = z.strictObject({
  employerId: z.uuid(),
  candidateId: z.uuid(),
  jobId: z.uuid().optional(),
  contactName: z.string().trim().min(2).max(120).optional().or(z.literal("")),
  channel: z.enum(["staff", "email", "whatsapp", "phone"]).default("staff"),
  comment: z.string().trim().max(1000).optional().or(z.literal("")),
});
const decideBody = z.strictObject({
  version: z.number().int().positive(),
  action: z.enum(["approve", "reject", "needs_info", "withdraw"]),
  reason: z.string().trim().max(500).optional(),
  reservationDays: z.number().int().min(1).max(180).optional(),
  fields: z.array(z.enum(FIELDS)).min(1).max(5).optional(),
});
const revokeBody = z.strictObject({ reason: z.string().trim().max(500).optional() });
const restoreBody = z.strictObject({ reason: z.string().trim().max(500).optional(), reservationDays: z.number().int().min(1).max(180).optional() });
const releaseBody = z.strictObject({ reason: z.string().trim().min(3).max(500) });

const RULES: Record<string, string> = {
  "rule.candidate_archived": "This candidate file is archived.",
  "rule.request_employer": "This employer is not available.",
  "rule.request_job": "This job belongs to another employer.",
  "rule.request_exists": "This employer already has an open request for this candidate.",
  "rule.request_not_open": "This request is no longer open.",
  "rule.request_reason": "Give a reason of at least 3 characters.",
  "rule.reservation_days": "Choose a reservation period of 1 to 180 days.",
  "rule.candidate_reserved": "This candidate is already reserved for another employer.",
  "rule.request_not_approved": "Only an approved request has access to revoke.",
  "rule.request_not_revoked": "Only revoked access can be restored.",
  "rule.no_reservation": "This candidate has no active reservation.",
};
const mapDbError = (e: any): never => {
  if (e?.code === "P0001" && e.hint === "conflict.version") {
    throw new HttpError(409, "conflict.version", "This record was changed by someone else.", { currentVersion: Number(e.detail) });
  }
  if (e?.code === "P0001" && e.hint === "rule.request_exists" && e.detail) throw new HttpError(409, e.hint, RULES[e.hint]!, { existingId: e.detail });
  if (e?.code === "P0001" && e.hint === "rule.candidate_reserved" && e.detail) {
    const d = JSON.parse(e.detail) as { employer: string; until: string };
    throw new HttpError(409, e.hint, RULES[e.hint]!, { reservedFor: d.employer, until: d.until });
  }
  if (e?.code === "P0001" && RULES[e.hint]) throw new HttpError(409, e.hint, RULES[e.hint]!);
  if (e?.code === "P0002") throw notFound(String(e.message).startsWith("candidate") ? "Candidate" : "Request");
  throw e;
};

const COLS = `r.id, r.employer_id, e.name AS employer_name, r.candidate_id, c.file_no, c.given_names, c.family_name, r.job_id,
  j.title AS job_title, r.contact_name, r.channel, r.comment, r.state, r.state_reason, r.created_at, r.decided_at, r.version,
  (SELECT display_name FROM users u WHERE u.id = r.created_by) AS created_by_name,
  (SELECT display_name FROM users u WHERE u.id = r.decided_by) AS decided_by_name,
  (SELECT row_to_json(x) FROM (SELECT ends_at, state FROM candidate_reservations cr WHERE cr.request_id = r.id
     ORDER BY cr.starts_at DESC LIMIT 1) x) AS reservation,
  (SELECT row_to_json(x) FROM (SELECT fields, revoked_at FROM employer_access_grants g WHERE g.request_id = r.id
     ORDER BY g.granted_at DESC LIMIT 1) x) AS access`;
const FROM = `FROM employer_requests r JOIN employers e ON e.id = r.employer_id JOIN candidates c ON c.id = r.candidate_id
  LEFT JOIN jobs j ON j.id = r.job_id`;
type Row = Record<string, any>;
const toRequest = (r: Row) => ({
  id: r.id, employer: { id: r.employer_id, name: r.employer_name },
  candidate: { id: r.candidate_id, fileNo: r.file_no, name: `${r.given_names} ${r.family_name}` },
  job: r.job_id ? { id: r.job_id, title: r.job_title } : null, contactName: r.contact_name, channel: r.channel, comment: r.comment,
  state: r.state, stateReason: r.state_reason, createdAt: r.created_at, createdByName: r.created_by_name,
  decidedAt: r.decided_at, decidedByName: r.decided_by_name, version: r.version,
  reservation: r.reservation ? { endsAt: r.reservation.ends_at, state: r.reservation.state } : null,
  access: r.access ? { fields: r.access.fields, revokedAt: r.access.revoked_at } : null,
});

export function registerEmployerRequestRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  const one = async (db: any, id: string) => {
    const row = (await db.query(`SELECT ${COLS} ${FROM} WHERE r.id=$1`, [id])).rows[0];
    if (!row) throw notFound("Request");
    return toRequest(row);
  };

  app.get("/api/v1/employer-requests", async (req) => {
    const ctx = guard(req);
    const q = parse(listQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const where: string[] = []; const params: unknown[] = [];
      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
      if (q.state === "open") where.push("r.state IN ('pending','needs_info')");
      else if (q.state) where.push(`r.state = ${p(q.state)}`);
      if (q.candidateId) where.push(`r.candidate_id = ${p(q.candidateId)}`);
      if (q.employerId) where.push(`r.employer_id = ${p(q.employerId)}`);
      const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const total = Number((await db.query(`SELECT count(*) AS n FROM employer_requests r ${w}`, params)).rows[0].n);
      const rows = (await db.query(`SELECT ${COLS} ${FROM} ${w} ORDER BY r.created_at DESC, r.id DESC LIMIT ${p(q.limit)}`, params)).rows;
      return { items: rows.map(toRequest), total };
    });
  });

  app.post("/api/v1/employer-requests", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(createBody, req.body);
    const created = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.create_employer_request($1,$2,$3,$4,$5,$6) AS id",
        [b.employerId, b.candidateId, b.jobId ?? null, b.contactName ?? "", b.channel, b.comment ?? ""]).catch(mapDbError)).rows[0].id as string;
      return await one(db, id);
    });
    return reply.code(201).send(created);
  });

  app.get("/api/v1/employer-requests/:id/history", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await one(db, id);
      const rows = (await db.query(
        `SELECT v.id, v.from_state, v.to_state, v.reason, v.at, u.display_name AS actor
           FROM employer_request_events v JOIN users u ON u.id = v.actor_id WHERE v.request_id=$1 ORDER BY v.at, v.id`, [id])).rows;
      return { items: rows.map((r) => ({ id: r.id, from: r.from_state, to: r.to_state, reason: r.reason, at: r.at, actor: r.actor })) };
    });
  });

  app.post("/api/v1/employer-requests/:id/decision", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(decideBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.decide_employer_request($1,$2,$3,$4,$5,$6)",
        [id, b.version, b.action, b.reason ?? null, b.reservationDays ?? null, b.fields ?? null]).catch(mapDbError);
      return one(db, id);
    });
  });

  app.post("/api/v1/employer-requests/:id/revoke", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(revokeBody, req.body ?? {});
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.revoke_employer_access($1,$2)", [id, b.reason ?? null]).catch(mapDbError);
      return one(db, id);
    });
  });

  app.post("/api/v1/employer-requests/:id/restore", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(restoreBody, req.body ?? {});
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const reserved = (await db.query("SELECT gb.restore_employer_access($1,$2,$3) AS r", [id, b.reason ?? null, b.reservationDays ?? null])
        .catch(mapDbError)).rows[0].r as boolean;
      return { reserved, request: await one(db, id) };
    });
  });

  app.get("/api/v1/candidates/:id/availability", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const a = (await db.query("SELECT * FROM gb.candidate_availability($1)", [id])).rows[0];
      if (!a) throw notFound("Candidate");
      return { state: a.state, employerName: a.employer_name, requestId: a.request_id, until: a.until };
    });
  });

  app.post("/api/v1/candidates/:id/reservation/release", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(releaseBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.release_reservation($1,$2)", [id, b.reason]).catch(mapDbError);
      const a = (await db.query("SELECT * FROM gb.candidate_availability($1)", [id])).rows[0];
      return { state: a?.state ?? "available" };
    });
  });
}
