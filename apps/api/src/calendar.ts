import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { sha256Hex } from "./security";
import { idempotent } from "./idempotency";
import type { AuthContext } from "./auth";

// Calendar (migration 0013, CAL-01). One row per appointment: the candidate card and the calendar page read and edit the
// same event, so a reschedule from either place is the same change. Reminders are kept by the database (one per offset,
// recomputed on reschedule, cancelled with the event); this module only reads them.

type Row = Record<string, any>;
const KINDS = ["interview", "appointment", "document_deadline", "visa", "other"] as const;
const idParam = z.strictObject({ id: z.uuid() });
const offsets = z.array(z.number().int().min(5).max(20160)).max(3)
  .refine((a) => new Set(a).size === a.length, { message: "Reminder times must be different." });
const tz = z.string().min(3).max(64).refine((v) => { try { new Intl.DateTimeFormat("en", { timeZone: v }); return true; } catch { return false; } },
  { message: "Unknown time zone." });

const createBody = z.strictObject({
  candidateId: z.uuid().optional(),
  applicationId: z.uuid().optional(),
  kind: z.enum(KINDS).default("appointment"),
  title: z.string().trim().min(2).max(160),
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }).optional(),
  timeZone: tz.default("Europe/Tirane"),
  location: z.string().trim().max(200).optional(),
  notes: z.string().trim().max(1000).optional(),
  reminderOffsets: offsets.default([1440, 60]),
  assigneeUserId: z.uuid().optional(),
});
const patchBody = z.strictObject({
  version: z.number().int().positive(),
  applicationId: z.uuid().nullable().optional(),
  kind: z.enum(KINDS).optional(),
  title: z.string().trim().min(2).max(160).optional(),
  startsAt: z.iso.datetime({ offset: true }).optional(),
  endsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  timeZone: tz.optional(),
  location: z.string().trim().max(200).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  reminderOffsets: offsets.optional(),
  assigneeUserId: z.uuid().optional(),
  status: z.enum(["scheduled", "done", "cancelled"]).optional(),
  cancelReason: z.string().trim().min(2).max(300).optional(),
});
const listQuery = z.strictObject({
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
  candidateId: z.uuid().optional(),
  mine: z.enum(["true", "false"]).default("false"),
  includeCancelled: z.enum(["true", "false"]).default("false"),
});
const candidateQuery = z.strictObject({ includePast: z.enum(["true", "false"]).default("true") });

const COLS = `e.id, e.candidate_id, e.application_id, e.kind, e.title, e.starts_at, e.ends_at, e.time_zone, e.location, e.notes, e.status,
  e.cancel_reason, e.reminder_offsets, e.creator_user_id, e.assignee_user_id, e.created_at, e.updated_at, e.version,
  c.file_no AS cand_file_no, c.given_names AS cand_given, c.family_name AS cand_family,
  (SELECT display_name FROM users u WHERE u.id = e.assignee_user_id) AS assignee_name,
  (SELECT display_name FROM users u WHERE u.id = e.creator_user_id) AS creator_name,
  (SELECT coalesce(json_agg(json_build_object('offsetMinutes', r.offset_minutes, 'dueAt', r.due_at, 'state', r.state)
     ORDER BY r.offset_minutes DESC), '[]') FROM reminders r WHERE r.event_id = e.id AND r.state <> 'cancelled') AS reminders`;
const FROM = "calendar_events e LEFT JOIN candidates c ON c.id = e.candidate_id";

const toEvent = (r: Row) => ({
  id: r.id, kind: r.kind, title: r.title, startsAt: r.starts_at, endsAt: r.ends_at, timeZone: r.time_zone,
  location: r.location, notes: r.notes, status: r.status, cancelReason: r.cancel_reason, reminderOffsets: r.reminder_offsets,
  // the candidate is shown only to people who may see the candidate (the join is under the candidate's own RLS)
  candidate: r.candidate_id ? (r.cand_file_no ? { id: r.candidate_id, fileNo: r.cand_file_no, name: `${r.cand_given} ${r.cand_family}` } : { id: r.candidate_id, fileNo: null, name: null }) : null,
  applicationId: r.application_id,
  assignee: { id: r.assignee_user_id, name: r.assignee_name }, createdBy: r.creator_name,
  reminders: r.reminders, createdAt: r.created_at, updatedAt: r.updated_at, version: r.version,
});

function requireIdemKey(key: unknown): string {
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
    throw new HttpError(422, "idempotency.key_required", "An Idempotency-Key header (8-128 URL-safe characters) is required.");
  }
  return key;
}
const audit = (db: PoolClient, actor: string, action: string, subject: string, detail: Record<string, unknown>, requestId: string) =>
  db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,$2,'calendar_event',$3,$4,$5)",
    [actor, action, subject, JSON.stringify(detail), requestId]);
const mapRule = (e: any): never => {
  if (e?.code === "P0001" && e.hint === "rule.candidate_archived") throw new HttpError(409, "rule.candidate_archived", "This candidate file is archived.");
  throw e;
};
const endsAfterStart = (s?: string | null, e?: string | null) => {
  if (s && e && new Date(e) < new Date(s)) throw new HttpError(422, "validation.failed", "The end must be after the start.", { fields: { endsAt: "after_start" } });
};
const one = async (db: PoolClient, id: string) => (await db.query(`SELECT ${COLS} FROM ${FROM} WHERE e.id=$1`, [id])).rows[0];

export function registerCalendarRoutes(app: FastifyInstance, deps: { appPool: Pool; now: () => Date }, guard: (req: any) => AuthContext) {
  app.get("/api/v1/calendar/events", async (req) => {
    const ctx = guard(req);
    const q = parse(listQuery, req.query);
    const span = new Date(q.to).getTime() - new Date(q.from).getTime();
    if (span < 0 || span > 62 * 86_400_000) throw new HttpError(422, "validation.failed", "Choose a range of up to 62 days.");
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const where = ["e.starts_at >= $1", "e.starts_at < $2"];
      const params: unknown[] = [q.from, q.to];
      if (q.includeCancelled === "false") where.push("e.status <> 'cancelled'");
      if (q.candidateId) { params.push(q.candidateId); where.push(`e.candidate_id = $${params.length}`); }
      if (q.mine === "true") { params.push(ctx.userId); where.push(`e.assignee_user_id = $${params.length}`); }
      const rows = (await db.query(`SELECT ${COLS} FROM ${FROM} WHERE ${where.join(" AND ")} ORDER BY e.starts_at, e.id LIMIT 500`, params)).rows;
      return { items: rows.map(toEvent) };
    });
  });

  // The candidate card: every event of one candidate, upcoming first.
  app.get("/api/v1/candidates/:id/events", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const q = parse(candidateQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      if (!(await db.query("SELECT 1 FROM candidates WHERE id=$1", [id])).rows[0]) throw notFound("Candidate");
      const past = q.includePast === "true" ? "" : "AND e.starts_at >= now() - interval '1 day'";
      const rows = (await db.query(
        `SELECT ${COLS} FROM ${FROM} WHERE e.candidate_id=$1 ${past}
          ORDER BY (e.status = 'scheduled' AND e.starts_at >= now()) DESC, e.starts_at LIMIT 200`, [id])).rows;
      return { items: rows.map(toEvent) };
    });
  });

  // Reminders that are due now for events assigned to me (shown in the CRM until the event has started).
  app.get("/api/v1/calendar/reminders/due", async (req) => {
    const ctx = guard(req);
    const now = deps.now();
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const rows = (await db.query(
        `SELECT DISTINCT ON (e.id) r.offset_minutes, r.due_at, ${COLS}
           FROM reminders r JOIN ${FROM} ON e.id = r.event_id
          WHERE r.state = 'pending' AND r.due_at <= $1 AND e.starts_at > $1 AND e.assignee_user_id = $2
          ORDER BY e.id, r.offset_minutes`, [now, ctx.userId])).rows;
      rows.sort((a, b) => +new Date(a.starts_at) - +new Date(b.starts_at));
      return { items: rows.map((r) => ({ offsetMinutes: r.offset_minutes, dueAt: r.due_at, event: toEvent(r) })) };
    });
  });

  app.post("/api/v1/calendar/events", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(createBody, req.body);
    endsAfterStart(b.startsAt, b.endsAt);
    if (b.applicationId && !b.candidateId) throw new HttpError(422, "validation.failed", "An application needs its candidate.", { fields: { applicationId: "needs_candidate" } });
    const key = requireIdemKey(req.headers["idempotency-key"]);
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, "POST /calendar/events", key, sha256Hex(JSON.stringify(b)), async () => {
        if (b.candidateId && !(await db.query("SELECT 1 FROM candidates WHERE id=$1", [b.candidateId])).rows[0]) throw notFound("Candidate");
        const ins = await db.query(
          `INSERT INTO calendar_events (candidate_id, application_id, kind, title, starts_at, ends_at, time_zone, location, notes,
             reminder_offsets, creator_user_id, assignee_user_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
          [b.candidateId ?? null, b.applicationId ?? null, b.kind, b.title, b.startsAt, b.endsAt ?? null, b.timeZone,
            b.location || null, b.notes || null, b.reminderOffsets, ctx.userId, b.assigneeUserId ?? ctx.userId]).catch(mapRule);
        const id = ins.rows[0].id;
        await audit(db, ctx.userId, "calendar.event_created", id, { kind: b.kind, candidateId: b.candidateId ?? null }, req.id);
        return { status: 201, body: toEvent(await one(db, id)) };
      }),
    );
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });

  app.patch("/api/v1/calendar/events/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(patchBody, req.body);
    if (b.status === "cancelled" && !b.cancelReason) {
      throw new HttpError(422, "validation.failed", "Give a reason for cancelling.", { fields: { cancelReason: "required" } });
    }
    if (b.cancelReason && b.status !== "cancelled") throw new HttpError(422, "validation.failed", "A reason is only for cancelling.");
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const cur = await one(db, id);
      if (!cur) throw notFound("Event");
      const can = (await db.query("SELECT gb.event_visible($1,$2,$3,'candidate:update') AS ok", [cur.candidate_id, cur.creator_user_id, cur.assignee_user_id])).rows[0].ok;
      if (!can) throw new HttpError(403, "auth.forbidden", "You cannot change this event.");
      endsAfterStart(b.startsAt ?? cur.starts_at.toISOString(), b.endsAt === undefined ? cur.ends_at?.toISOString() : b.endsAt);
      const map: Record<string, string> = {
        applicationId: "application_id", kind: "kind", title: "title", startsAt: "starts_at", endsAt: "ends_at", timeZone: "time_zone",
        location: "location", notes: "notes", reminderOffsets: "reminder_offsets", assigneeUserId: "assignee_user_id", status: "status",
      };
      const sets: string[] = [];
      const params: unknown[] = [id, b.version];
      for (const [k, col] of Object.entries(map)) {
        const v = (b as any)[k];
        if (v === undefined) continue;
        params.push(v === "" ? null : v);
        sets.push(`${col} = $${params.length}`);
      }
      // leaving "cancelled" clears the reason; cancelling stores it
      if (b.status) { params.push(b.status === "cancelled" ? b.cancelReason : null); sets.push(`cancel_reason = $${params.length}`); }
      if (!sets.length) throw new HttpError(422, "validation.failed", "Nothing to change.");
      const r = await db.query(`UPDATE calendar_events SET ${sets.join(", ")} WHERE id=$1 AND version=$2 RETURNING id`, params).catch(mapRule);
      if (!r.rows[0]) {
        const v = (await db.query("SELECT version FROM calendar_events WHERE id=$1", [id])).rows[0];
        if (!v) throw notFound("Event");
        throw new HttpError(409, "conflict.version", "This event was changed by someone else. Reload and try again.", { currentVersion: v.version });
      }
      const action = b.status === "cancelled" ? "calendar.event_cancelled" : b.startsAt ? "calendar.event_rescheduled" : "calendar.event_updated";
      await audit(db, ctx.userId, action, id, { fields: Object.keys(b).filter((k) => k !== "version" && k !== "notes" && k !== "cancelReason") }, req.id);
      return toEvent(await one(db, id));
    });
  });
}
