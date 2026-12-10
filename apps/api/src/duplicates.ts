import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { sha256Hex } from "./security";
import { idempotent } from "./idempotency";
import type { AuthContext } from "./auth";

// Duplicate engine (migration 0011). Detection happens in PostgreSQL on every write; this module only reads.
//  - Staff: GET /candidates/:id/duplicates → matches they can already see + a yes/no for the rest (BR-02 fixed message).
//  - Reviewers (`duplicate:review`): the queue of pairs, both sides, and the decision.
//  - Mergers (`duplicate:merge`, migration 0012): merge a "same person" pair into one surviving file, and undo it.
//    A merge moves nothing: the other file is archived with a pointer to the survivor (BR-06 keeps originals intact).

type Row = Record<string, any>;
const idParam = z.strictObject({ id: z.uuid() });
const listQuery = z.strictObject({
  state: z.enum(["open", "same_person", "not_duplicate"]).default("open"),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const decideBody = z.strictObject({
  version: z.number().int().positive(),
  state: z.enum(["open", "same_person", "not_duplicate"]),
  note: z.string().trim().max(500).optional(),
});

const mergeBody = z.strictObject({ survivorId: z.uuid() });

// Business-rule refusals raised by gb.merge_candidates / gb.undo_merge / the review guard (SQLSTATE P0001 + HINT).
const MERGE_RULES: Record<string, string> = {
  "rule.merge_needs_same_person": "Only a pair marked as the same person can be merged.",
  "rule.merge_archived": "Both files must be active to be merged.",
  "rule.merge_chain": "Other files were merged into this one. Undo those merges first.",
  "rule.merge_open_applications": "The file to merge away still has applications in progress. Close them first.",
  "rule.merge_already_undone": "This merge was already undone.",
  "rule.merge_undo_first": "Undo the merge before changing this decision.",
};
const mapRule = (e: any): never => {
  if (e?.code === "P0001" && MERGE_RULES[e.hint]) throw new HttpError(409, e.hint, MERGE_RULES[e.hint]!);
  if (e?.code === "P0002") throw notFound(String(e.message).startsWith("merge") ? "Merge" : "Review");
  throw e;
};

function requireIdemKey(key: unknown): string {
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
    throw new HttpError(422, "idempotency.key_required", "An Idempotency-Key header (8-128 URL-safe characters) is required.");
  }
  return key;
}

const audit = (db: PoolClient, actor: string, action: string, subject: string, detail: Record<string, unknown>, requestId: string) =>
  db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,$2,'duplicate_review',$3,$4,$5)",
    [actor, action, subject, JSON.stringify(detail), requestId]);

const requireReviewer = async (db: PoolClient) => {
  const ok = (await db.query("SELECT gb.has_perm_any('duplicate:review') AS ok")).rows[0].ok;
  if (!ok) throw new HttpError(403, "auth.forbidden", "Only reviewers can open the duplicate queue.");
};

const side = (r: Row | undefined) => r ? {
  id: r.id, fileNo: r.file_no, givenNames: r.given_names, familyName: r.family_name,
  dateOfBirth: r.date_of_birth, nationality: r.nationality, createdBy: r.creator_name, createdAt: r.created_at,
} : null;

async function toReview(db: PoolClient, r: Row) {
  const sideOf = async (id: string) =>
    side((await db.query("SELECT id, file_no, given_names, family_name, date_of_birth::text AS date_of_birth, nationality, creator_name, created_at FROM gb.duplicate_review_side($1)", [id])).rows[0]);
  const m = (await db.query("SELECT id, survivor_id, merged_id, merged_at, merged_by_name FROM gb.review_merge($1)", [r.id])).rows[0];
  return {
    id: r.id, state: r.state, signals: r.signals, decidedBy: r.decided_by_name ?? null, decidedAt: r.decided_at, note: r.decision_note,
    createdAt: r.created_at, updatedAt: r.updated_at, version: r.version,
    a: await sideOf(r.candidate_a), b: await sideOf(r.candidate_b),
    merge: m ? { id: m.id, survivorId: m.survivor_id, mergedId: m.merged_id, mergedAt: m.merged_at, mergedBy: m.merged_by_name } : null,
  };
}

const REVIEW_COLS = `r.id, r.candidate_a, r.candidate_b, r.signals, r.state, r.decided_at, r.decision_note, r.created_at, r.updated_at, r.version,
  (SELECT display_name FROM users u WHERE u.id = r.decided_by) AS decided_by_name`;

export function registerDuplicateRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  app.get("/api/v1/candidates/:id/duplicates", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      if (!(await db.query("SELECT 1 FROM candidates WHERE id=$1", [id])).rows[0]) throw notFound("Candidate");
      const rows = (await db.query("SELECT other_id, signals, visible FROM gb.candidate_duplicates($1)", [id])).rows;
      const visible = rows.filter((r) => r.visible);
      const info = visible.length
        ? (await db.query("SELECT id, file_no, given_names, family_name FROM candidates WHERE id = ANY($1::uuid[])", [visible.map((r) => r.other_id)])).rows
        : [];
      const byId = new Map(info.map((c) => [c.id, c]));
      return {
        matches: visible.filter((r) => byId.has(r.other_id)).map((r) => {
          const c = byId.get(r.other_id)!;
          return { candidateId: c.id, fileNo: c.file_no, name: `${c.given_names} ${c.family_name}`, signals: r.signals };
        }),
        // A match on a candidate this user cannot see: shown only as the fixed BR-02 message.
        possibleElsewhere: rows.some((r) => !r.visible),
      };
    });
  });

  app.get("/api/v1/duplicate-reviews", async (req) => {
    const ctx = guard(req);
    const q = parse(listQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await requireReviewer(db);
      const rows = (await db.query(
        `SELECT ${REVIEW_COLS} FROM duplicate_reviews r WHERE r.state = $1 ORDER BY r.updated_at DESC, r.id LIMIT $2`, [q.state, q.limit])).rows;
      const counts = (await db.query("SELECT state, count(*)::int AS n FROM duplicate_reviews GROUP BY state")).rows;
      const items = [];
      for (const r of rows) items.push(await toReview(db, r));
      return { items, counts: Object.fromEntries(["open", "same_person", "not_duplicate"].map((s) => [s, counts.find((c) => c.state === s)?.n ?? 0])) };
    });
  });

  app.patch("/api/v1/duplicate-reviews/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(decideBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await requireReviewer(db);
      const r = await db.query(
        `UPDATE duplicate_reviews SET state=$3,
            decided_by = CASE WHEN $3 = 'open' THEN NULL ELSE gb.actor_id() END,
            decided_at = CASE WHEN $3 = 'open' THEN NULL ELSE now() END,
            decision_note = $4
          WHERE id=$1 AND version=$2 RETURNING id`, [id, b.version, b.state, b.note || null]).catch(mapRule);
      if (!r.rows[0]) {
        const cur = (await db.query("SELECT version FROM duplicate_reviews WHERE id=$1", [id])).rows[0];
        if (!cur) throw notFound("Review");
        throw new HttpError(409, "conflict.version", "This review was changed by someone else. Reload and try again.", { currentVersion: cur.version });
      }
      await audit(db, ctx.userId, `duplicate.${b.state}`, id, { hasNote: Boolean(b.note) }, req.id);
      return toReview(db, (await db.query(`SELECT ${REVIEW_COLS} FROM duplicate_reviews r WHERE r.id=$1`, [id])).rows[0]);
    });
  });
  app.post("/api/v1/duplicate-reviews/:id/merge", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const body = parse(mergeBody, req.body);
    const key = requireIdemKey(req.headers["idempotency-key"]);
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, `POST /duplicate-reviews/${id}/merge`, key, sha256Hex(JSON.stringify(body)), async () => {
        await requireReviewer(db);
        const mergeId = (await db.query("SELECT gb.merge_candidates($1, $2) AS id", [id, body.survivorId]).catch(mapRule)).rows[0].id;
        const m = (await db.query("SELECT survivor_id, merged_id FROM gb.review_merge($1)", [id])).rows[0];
        await audit(db, ctx.userId, "duplicate.merged", id, { mergeId, survivorId: m.survivor_id, mergedId: m.merged_id }, req.id);
        return { status: 201, body: await toReview(db, (await db.query(`SELECT ${REVIEW_COLS} FROM duplicate_reviews r WHERE r.id=$1`, [id])).rows[0]) };
      }),
    );
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });

  app.post("/api/v1/candidate-merges/:id/undo", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const key = requireIdemKey(req.headers["idempotency-key"]);
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, `POST /candidate-merges/${id}/undo`, key, sha256Hex(id), async () => {
        await requireReviewer(db);
        const m = (await db.query("SELECT review_id, survivor_id, merged_id FROM candidate_merges WHERE id=$1", [id])).rows[0];
        if (!m) throw notFound("Merge");
        await db.query("SELECT gb.undo_merge($1)", [id]).catch(mapRule);
        await audit(db, ctx.userId, "duplicate.merge_undone", m.review_id, { mergeId: id, survivorId: m.survivor_id, mergedId: m.merged_id }, req.id);
        return { status: 200, body: await toReview(db, (await db.query(`SELECT ${REVIEW_COLS} FROM duplicate_reviews r WHERE r.id=$1`, [m.review_id])).rows[0]) };
      }),
    );
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });
}
