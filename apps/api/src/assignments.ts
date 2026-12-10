import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { sha256Hex } from "./security";
import { idempotent } from "./idempotency";
import type { AuthContext } from "./auth";

// Who a file belongs to (blueprint C03, T08). Only the owner reassigns, always with a reason, through
// gb.reassign_candidate(); the database refuses any other change to these columns and keeps the history.

const idParam = z.strictObject({ id: z.uuid() });
const reassignBody = z.strictObject({
  version: z.number().int().positive(),
  assigneeUserId: z.uuid().nullable(),
  ownerUserId: z.uuid().nullable(),
  departmentId: z.uuid().nullable(),
  reason: z.string().trim().min(3).max(500),
});

const RULES: Record<string, string> = {
  "rule.candidate_archived": "Archived files cannot be reassigned.",
  "rule.reassign_reason": "Give a reason of 3 to 500 characters.",
  "rule.reassign_user_inactive": "Choose an active staff member.",
  "rule.reassign_department": "That department belongs to another company.",
  "rule.reassign_no_change": "Nothing changes: pick a different person or department.",
};
const mapRule = (e: any): never => {
  if (e?.code === "P0001" && e.hint === "conflict.version") {
    throw new HttpError(409, "conflict.version", "This record was changed by someone else. Reload and try again.", { currentVersion: Number(e.detail) });
  }
  if (e?.code === "P0001" && RULES[e.hint]) throw new HttpError(409, e.hint, RULES[e.hint]!);
  if (e?.code === "P0002") throw notFound("Candidate");
  if (e?.code === "42501") throw new HttpError(403, "auth.forbidden", "Only the owner can reassign a file.");
  throw e;
};

function requireIdemKey(key: unknown): string {
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
    throw new HttpError(422, "idempotency.key_required", "An Idempotency-Key header (8-128 URL-safe characters) is required.");
  }
  return key;
}

type Ref = { id: string; name: string } | null;

async function loadAssignment(db: PoolClient, id: string, isOwner: boolean) {
  const c = (await db.query(
    "SELECT id, version, archived_at, creator_user_id, owner_user_id, assignee_user_id, department_id FROM candidates WHERE id=$1", [id])).rows[0];
  if (!c) throw notFound("Candidate");
  const hist = (await db.query(
    `SELECT id, changed_by, changed_at, reason, old_assignee_user_id, new_assignee_user_id, old_owner_user_id, new_owner_user_id,
            old_department_id, new_department_id
       FROM candidate_assignments WHERE candidate_id=$1 ORDER BY changed_at DESC, id`, [id])).rows;
  const userIds = new Set<string>();
  const deptIds = new Set<string>();
  for (const u of [c.creator_user_id, c.owner_user_id, c.assignee_user_id]) if (u) userIds.add(u);
  if (c.department_id) deptIds.add(c.department_id);
  for (const h of hist) {
    for (const u of [h.changed_by, h.old_assignee_user_id, h.new_assignee_user_id, h.old_owner_user_id, h.new_owner_user_id]) if (u) userIds.add(u);
    for (const d of [h.old_department_id, h.new_department_id]) if (d) deptIds.add(d);
  }
  const users = new Map<string, string>((await db.query("SELECT id, display_name FROM users WHERE id = ANY($1::uuid[])", [[...userIds]])).rows
    .map((r) => [r.id, r.display_name]));
  const depts = new Map<string, string>((await db.query("SELECT id, name FROM gb.department_names($1::uuid[])", [[...deptIds]])).rows
    .map((r) => [r.id, r.name]));
  const u = (x: string | null): Ref => (x ? { id: x, name: users.get(x) ?? "—" } : null);
  const d = (x: string | null): Ref => (x ? { id: x, name: depts.get(x) ?? "—" } : null);
  return {
    candidateId: c.id,
    version: c.version,
    creator: u(c.creator_user_id),
    owner: u(c.owner_user_id),
    assignee: u(c.assignee_user_id),
    department: d(c.department_id),
    canReassign: isOwner && !c.archived_at,
    history: hist.map((h) => ({
      id: h.id, changedAt: h.changed_at, changedBy: u(h.changed_by), reason: h.reason,
      assignee: { from: u(h.old_assignee_user_id), to: u(h.new_assignee_user_id) },
      owner: { from: u(h.old_owner_user_id), to: u(h.new_owner_user_id) },
      department: { from: d(h.old_department_id), to: d(h.new_department_id) },
    })),
  };
}

export function registerAssignmentRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  const base = "/api/v1/candidates/:id";

  app.get(`${base}/assignment`, async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, (db) => loadAssignment(db, id, ctx.isOwner));
  });

  app.get(`${base}/assignment/options`, async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    if (!ctx.isOwner) throw new HttpError(403, "auth.forbidden", "Only the owner can reassign a file.");
    return withActor(deps.appPool, ctx.userId, async (db) => {
      if (!(await db.query("SELECT 1 FROM candidates WHERE id=$1", [id])).rows[0]) throw notFound("Candidate");
      const rows = (await db.query("SELECT kind, id, name FROM gb.reassign_options($1)", [id])).rows;
      return {
        users: rows.filter((r) => r.kind === "user").map((r) => ({ id: r.id, name: r.name })),
        departments: rows.filter((r) => r.kind === "department").map((r) => ({ id: r.id, name: r.name })),
      };
    });
  });

  app.post(`${base}/reassign`, async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const body = parse(reassignBody, req.body);
    const key = requireIdemKey(req.headers["idempotency-key"]);
    if (!ctx.isOwner) throw new HttpError(403, "auth.forbidden", "Only the owner can reassign a file.");
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, `POST /candidates/${id}/reassign`, key, sha256Hex(JSON.stringify(body)), async () => {
        const hid = (await db.query("SELECT gb.reassign_candidate($1,$2,$3,$4,$5,$6) AS id",
          [id, body.version, body.assigneeUserId, body.ownerUserId, body.departmentId, body.reason]).catch(mapRule)).rows[0].id;
        await db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,'candidate.reassigned','candidate',$2,$3,$4)",
          [ctx.userId, id, JSON.stringify({ historyId: hid, assigneeUserId: body.assigneeUserId, ownerUserId: body.ownerUserId, departmentId: body.departmentId }), req.id]);
        return { status: 200, body: await loadAssignment(db, id, true) };
      }),
    );
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });
}
