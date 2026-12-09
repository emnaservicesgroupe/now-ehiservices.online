import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { sha256Hex } from "./security";
import type { AuthContext } from "./auth";

// Row-level visibility is enforced by PostgreSQL itself (docs/04 §5): every query here runs as `gb_app`
// inside withActor(), so a bug in this file cannot widen what a staff member sees.

const Sex = z.enum(["male", "female", "unknown"]);
const Name = z.string().trim().min(1).max(120);

const createBody = z.strictObject({
  legalEntityId: z.uuid(),
  givenNames: Name,
  familyName: Name,
  sex: Sex.default("unknown"),
  departmentId: z.uuid().nullish(),
});
const patchBody = z.strictObject({
  version: z.number().int().positive(),
  givenNames: Name.optional(),
  familyName: Name.optional(),
  sex: Sex.optional(),
  departmentId: z.uuid().nullable().optional(),
});
const listQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().max(200).optional(),
  sex: Sex.optional(),
  q: z.string().trim().min(1).max(100).optional(),
});
const idParam = z.strictObject({ id: z.uuid() });
const cursorShape = z.tuple([z.string().max(64), z.uuid()]);

const COLS = `id, file_no, legal_entity_id, given_names, family_name, sex, department_id, creator_user_id, owner_user_id, assignee_user_id, archived_at, created_at, updated_at, version`;

type Row = Record<string, any>;
export const toCandidate = (r: Row) => ({
  id: r.id, fileNo: r.file_no, legalEntityId: r.legal_entity_id, givenNames: r.given_names, familyName: r.family_name,
  sex: r.sex, departmentId: r.department_id, creatorUserId: r.creator_user_id, ownerUserId: r.owner_user_id,
  assigneeUserId: r.assignee_user_id, archivedAt: r.archived_at, createdAt: r.created_at, updatedAt: r.updated_at, version: r.version,
});

const audit = (db: PoolClient, actor: string, action: string, subjectId: string, detail: Record<string, unknown>, requestId: string) =>
  db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,$2,'candidate',$3,$4,$5)",
    [actor, action, subjectId, JSON.stringify(detail), requestId]);

/**
 * Idempotent write (docs/03 §idempotency). The key row is inserted in the SAME transaction as the work, so a
 * crash never leaves a key without its effect; two concurrent identical requests serialize on the unique index.
 */
export async function idempotent(
  db: PoolClient, actorId: string, route: string, key: string, requestHash: string,
  run: () => Promise<{ status: number; body: unknown }>,
): Promise<{ status: number; body: unknown; replayed: boolean }> {
  const ins = await db.query(
    "INSERT INTO idempotency_keys (actor_id, route, key, request_hash) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING 1",
    [actorId, route, key, requestHash],
  );
  if (ins.rowCount === 1) {
    const out = await run();
    await db.query("UPDATE idempotency_keys SET response=$4 WHERE actor_id=$1 AND route=$2 AND key=$3", [actorId, route, key, JSON.stringify(out)]);
    return { ...out, replayed: false };
  }
  const prev = (await db.query("SELECT request_hash, response FROM idempotency_keys WHERE actor_id=$1 AND route=$2 AND key=$3", [actorId, route, key])).rows[0];
  if (!prev || prev.request_hash !== requestHash) {
    throw new HttpError(422, "idempotency.key_reuse", "This Idempotency-Key was already used with a different request.");
  }
  if (!prev.response) throw new HttpError(409, "idempotency.in_progress", "A request with this key is still being processed.");
  return { ...prev.response, replayed: true };
}

export const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => "\\" + c);

export function registerCandidateRoutes(
  app: FastifyInstance,
  deps: { appPool: Pool },
  guard: (req: any) => AuthContext,
) {
  const base = "/api/v1/candidates";

  app.post(base, async (req, reply) => {
    const ctx = guard(req);
    const body = parse(createBody, req.body);
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
      throw new HttpError(422, "idempotency.key_required", "An Idempotency-Key header (8-128 URL-safe characters) is required.");
    }
    const hash = sha256Hex(JSON.stringify(body));
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, "POST /candidates", key, hash, async () => {
        const fileNo = (await db.query("SELECT gb.next_file_no($1) AS n", [body.legalEntityId])).rows[0].n as string;
        const r = await db.query(
          `INSERT INTO candidates (legal_entity_id, file_no, given_names, family_name, sex, department_id, creator_user_id, owner_user_id, assignee_user_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$7) RETURNING ${COLS}`,
          [body.legalEntityId, fileNo, body.givenNames, body.familyName, body.sex, body.departmentId ?? null, ctx.userId],
        );
        await audit(db, ctx.userId, "candidate.created", r.rows[0].id, { fileNo }, req.id);
        return { status: 201, body: toCandidate(r.rows[0]) };
      }),
    );
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });

  app.get(base, async (req) => {
    const ctx = guard(req);
    const q = parse(listQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const where = ["archived_at IS NULL"];
      const params: unknown[] = [];
      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
      if (q.sex) where.push(`sex = ${p(q.sex)}`);
      if (q.q) { const n = p(`%${escapeLike(q.q)}%`); where.push(`(given_names ILIKE ${n} ESCAPE '\\' OR family_name ILIKE ${n} ESCAPE '\\' OR file_no ILIKE ${n} ESCAPE '\\')`); }
      // Exact count of what THIS actor may see under the same filters (BR: counters respect scope).
      const total = Number((await db.query(`SELECT count(*) AS n FROM candidates WHERE ${where.join(" AND ")}`, params)).rows[0].n);
      if (q.cursor) {
        let c: z.infer<typeof cursorShape>;
        try { c = cursorShape.parse(JSON.parse(Buffer.from(q.cursor, "base64url").toString("utf8"))); }
        catch { throw new HttpError(422, "validation.failed", "The cursor is invalid."); }
        where.push(`(created_at, id) < (${p(c[0])}::timestamptz, ${p(c[1])}::uuid)`);
      }
      const rows = (await db.query(
        `SELECT ${COLS}, created_at::text AS cursor_ts FROM candidates WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ${p(q.limit + 1)}`,
        params,
      )).rows;
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map(toCandidate),
        total,
        nextCursor: rows.length > q.limit && last ? Buffer.from(JSON.stringify([last.cursor_ts, last.id])).toString("base64url") : null,
      };
    });
  });

  app.get(`${base}/:id`, async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const r = await withActor(deps.appPool, ctx.userId, (db) => db.query(`SELECT ${COLS} FROM candidates WHERE id=$1`, [id]));
    if (!r.rows[0]) throw notFound("Candidate"); // 404, never 403: do not reveal that a hidden record exists
    return toCandidate(r.rows[0]);
  });

  app.patch(`${base}/:id`, async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const { version, ...changes } = parse(patchBody, req.body);
    const map: Record<string, string> = { givenNames: "given_names", familyName: "family_name", sex: "sex", departmentId: "department_id" };
    const sets: string[] = [];
    const params: unknown[] = [id, version];
    for (const [k, v] of Object.entries(changes)) {
      if (v === undefined) continue;
      params.push(v);
      sets.push(`${map[k]} = $${params.length}`);
    }
    if (sets.length === 0) throw new HttpError(422, "validation.failed", "Nothing to update.");
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const r = await db.query(
        `UPDATE candidates SET ${sets.join(", ")} WHERE id=$1 AND version=$2 AND archived_at IS NULL RETURNING ${COLS}`, params);
      if (r.rows[0]) {
        await audit(db, ctx.userId, "candidate.updated", id, { fields: Object.keys(changes) }, req.id);
        return toCandidate(r.rows[0]);
      }
      // Distinguish "someone else changed it" (409, tell the client the current version) from "not yours" (404/403).
      const cur = (await db.query("SELECT version FROM candidates WHERE id=$1", [id])).rows[0];
      if (!cur) throw notFound("Candidate");
      if (cur.version !== version) {
        throw new HttpError(409, "conflict.version", "This record was changed by someone else. Reload and try again.", { currentVersion: cur.version });
      }
      throw new HttpError(403, "auth.forbidden", "You do not have permission to change this candidate.");
    });
  });
}
