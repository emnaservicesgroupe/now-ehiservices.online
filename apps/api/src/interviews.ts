import { createHash } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import type { AuthContext } from "./auth";
import { checkDocument, safeFileName } from "./document-check";

// Interviews and employer documents on an employer request (blueprint §09, T22, T23). Writes go through the
// SECURITY DEFINER functions of migration 0017; this layer validates input, checks file bytes and shapes responses.

export const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;
const idParam = z.strictObject({ id: z.uuid() });
const localDateTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, "Use YYYY-MM-DDTHH:MM");
const timezone = z.string().regex(/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+$/).max(64);
const proposeBody = z.strictObject({
  localStart: localDateTime,
  timezone: timezone.default("Europe/Tirane"),
  durationMin: z.number().int().min(10).max(480).default(30),
  method: z.enum(["video", "phone", "in_person"]),
  place: z.string().trim().max(500).optional(),
  interviewer: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(1000).optional(),
  overrideReason: z.string().trim().max(500).optional(),
});
const rescheduleBody = z.strictObject({
  version: z.number().int().positive(),
  localStart: localDateTime,
  timezone: timezone.default("Europe/Tirane"),
  durationMin: z.number().int().min(10).max(480).optional(),
  reason: z.string().trim().max(500),
  overrideReason: z.string().trim().max(500).optional(),
});
const stateBody = z.strictObject({
  version: z.number().int().positive(),
  action: z.enum(["confirm", "request_reschedule", "cancel", "complete", "no_show"]),
  reason: z.string().trim().max(500).optional(),
});
const listQuery = z.strictObject({
  scope: z.enum(["upcoming", "all"]).default("upcoming"),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const uploadQuery = z.strictObject({
  kind: z.enum(["contract", "visa", "work_permit", "other"]),
  fileName: z.string().max(300).optional(),
});
const reviewBody = z.strictObject({
  action: z.enum(["accept", "reject", "needs_replacement"]),
  reason: z.string().trim().max(500).optional(),
});
const docListQuery = z.strictObject({ review: z.enum(["pending"]).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) });

const RULES: Record<string, string> = {
  "rule.interview_request_closed": "This request is closed, so no interview can be arranged on it.",
  "rule.interview_timezone": "Choose a valid time zone.",
  "rule.interview_past": "Choose a time in the future.",
  "rule.interview_conflict": "This time overlaps another interview of the same candidate.",
  "rule.interview_closed": "This interview is already closed.",
  "rule.interview_state": "This step is not possible for the interview's current state.",
  "rule.interview_not_approved": "An interview can be confirmed only after the office approves the request.",
  "rule.interview_not_started": "The interview has not started yet.",
  "rule.interview_reason": "Give a reason of at least 3 characters.",
  "rule.document_no_access": "Documents can be added only on an approved request with active access.",
  "rule.document_blocked": "This file failed the safety check and cannot be opened.",
  "rule.document_reviewed": "This document version has already been reviewed.",
  "rule.document_reason": "Give a reason of at least 3 characters.",
};
const mapDbError = (e: any): never => {
  if (e?.code === "P0001" && e.hint === "conflict.version") {
    throw new HttpError(409, "conflict.version", "This record was changed by someone else.", { currentVersion: Number(e.detail) });
  }
  if (e?.code === "P0001" && e.hint === "rule.interview_conflict" && e.detail) {
    const d = JSON.parse(e.detail) as { employer: string; startsAt: string; minutes: number };
    throw new HttpError(409, e.hint, RULES[e.hint]!, { conflictEmployer: d.employer, conflictStartsAt: d.startsAt, conflictMinutes: d.minutes });
  }
  if (e?.code === "P0001" && RULES[e.hint]) throw new HttpError(409, e.hint, RULES[e.hint]!);
  if (e?.code === "P0002") {
    const m = String(e.message);
    throw notFound(m.startsWith("interview") ? "Interview" : m.startsWith("document") ? "Document" : "Request");
  }
  throw e;
};

const ICOLS = `i.id, i.request_id, i.candidate_id, c.file_no, c.given_names, c.family_name, i.employer_id, e.name AS employer_name,
  i.starts_at, to_char(i.starts_at AT TIME ZONE i.timezone, 'YYYY-MM-DD"T"HH24:MI') AS local_start, i.timezone, i.duration_min,
  i.method, i.place, i.interviewer, i.notes, i.state, i.state_reason, i.conflict_override, i.created_at, i.version,
  (SELECT display_name FROM users u WHERE u.id = i.created_by) AS created_by_name, r.state AS request_state`;
const IFROM = `FROM interviews i JOIN employer_requests r ON r.id = i.request_id JOIN candidates c ON c.id = i.candidate_id
  JOIN employers e ON e.id = i.employer_id`;
type Row = Record<string, any>;
const toInterview = (r: Row) => ({
  id: r.id, requestId: r.request_id, requestState: r.request_state,
  candidate: { id: r.candidate_id, fileNo: r.file_no, name: `${r.given_names} ${r.family_name}` },
  employer: { id: r.employer_id, name: r.employer_name },
  startsAt: r.starts_at, localStart: r.local_start, timezone: r.timezone, durationMin: r.duration_min, method: r.method,
  place: r.place, interviewer: r.interviewer, notes: r.notes, state: r.state, stateReason: r.state_reason,
  conflictOverride: r.conflict_override, createdAt: r.created_at, createdByName: r.created_by_name, version: r.version,
});

const DCOLS = `d.id, d.request_id, d.candidate_id, d.employer_id, e.name AS employer_name, c.file_no, c.given_names, c.family_name,
  d.kind, d.version_no, d.supersedes, d.file_name, d.content_type, d.byte_size, d.scan_state, d.scan_note, d.review_state,
  d.review_reason, d.reviewed_at, d.uploaded_at, d.uploaded_via,
  (SELECT display_name FROM users u WHERE u.id = d.uploaded_by) AS uploaded_by_name,
  (SELECT display_name FROM users u WHERE u.id = d.reviewed_by) AS reviewed_by_name`;
const DFROM = `FROM employer_documents d JOIN employers e ON e.id = d.employer_id JOIN candidates c ON c.id = d.candidate_id`;
const toDocument = (r: Row) => ({
  id: r.id, requestId: r.request_id, employer: { id: r.employer_id, name: r.employer_name },
  candidate: { id: r.candidate_id, fileNo: r.file_no, name: `${r.given_names} ${r.family_name}` },
  kind: r.kind, versionNo: r.version_no, supersedes: r.supersedes, fileName: r.file_name, contentType: r.content_type,
  byteSize: r.byte_size, scanState: r.scan_state, scanNote: r.scan_note, reviewState: r.review_state, reviewReason: r.review_reason,
  reviewedAt: r.reviewed_at, reviewedByName: r.reviewed_by_name, uploadedAt: r.uploaded_at, uploadedByName: r.uploaded_by_name, uploadedVia: r.uploaded_via,
});

export function registerInterviewRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  // Employer documents arrive as raw bytes; their type is decided from the bytes, so the declared type is not trusted.
  // No parser-level limit: the route's own bodyLimit applies, and every other route keeps the server's 1 MB default.
  // Shared with candidate documents, which may have registered it first.
  if (!app.hasContentTypeParser("application/octet-stream")) app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  const oneInterview = async (db: any, id: string) => {
    const row = (await db.query(`SELECT ${ICOLS} ${IFROM} WHERE i.id=$1`, [id])).rows[0];
    if (!row) throw notFound("Interview");
    return toInterview(row);
  };
  const oneDocument = async (db: any, id: string) => {
    const row = (await db.query(`SELECT ${DCOLS} ${DFROM} WHERE d.id=$1`, [id])).rows[0];
    if (!row) throw notFound("Document");
    return toDocument(row);
  };
  const requestVisible = async (db: any, id: string) => {
    if (!(await db.query("SELECT 1 FROM employer_requests WHERE id=$1", [id])).rowCount) throw notFound("Request");
  };

  // ───────────── interviews ─────────────
  app.get("/api/v1/interviews", async (req) => {
    const ctx = guard(req);
    const q = parse(listQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const w = q.scope === "upcoming"
        ? "WHERE i.state IN ('proposed','confirmed','reschedule_requested') AND i.starts_at + make_interval(mins => i.duration_min) > now()"
        : "";
      const rows = (await db.query(`SELECT ${ICOLS} ${IFROM} ${w} ORDER BY i.starts_at, i.id LIMIT $1`, [q.limit])).rows;
      const total = Number((await db.query(`SELECT count(*) AS n ${IFROM} ${w}`)).rows[0].n);   // the same filter and the same row security as the list
      return { items: rows.map(toInterview), total };
    });
  });

  app.get("/api/v1/employer-requests/:id/interviews", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await requestVisible(db, id);
      const rows = (await db.query(`SELECT ${ICOLS} ${IFROM} WHERE i.request_id=$1 ORDER BY i.starts_at DESC, i.id`, [id])).rows;
      return { items: rows.map(toInterview) };
    });
  });

  app.post("/api/v1/employer-requests/:id/interviews", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(proposeBody, req.body);
    const created = await withActor(deps.appPool, ctx.userId, async (db) => {
      const iid = (await db.query("SELECT gb.propose_interview($1,$2,$3,$4,$5,$6,$7,$8,$9) AS id",
        [id, b.localStart, b.timezone, b.durationMin, b.method, b.place ?? null, b.interviewer ?? null, b.notes ?? null,
         b.overrideReason || null]).catch(mapDbError)).rows[0].id as string;
      return await oneInterview(db, iid);
    });
    return reply.code(201).send(created);
  });

  app.post("/api/v1/interviews/:id/reschedule", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(rescheduleBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.reschedule_interview($1,$2,$3,$4,$5,$6,$7)",
        [id, b.version, b.localStart, b.timezone, b.durationMin ?? null, b.reason, b.overrideReason || null]).catch(mapDbError);
      return oneInterview(db, id);
    });
  });

  app.post("/api/v1/interviews/:id/state", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(stateBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_interview_state($1,$2,$3,$4)", [id, b.version, b.action, b.reason ?? null]).catch(mapDbError);
      return oneInterview(db, id);
    });
  });

  app.get("/api/v1/interviews/:id/history", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await oneInterview(db, id);
      const rows = (await db.query(
        `SELECT v.id, v.from_state, v.to_state, v.starts_at, v.timezone, v.reason, v.at, u.display_name AS actor
           FROM interview_events v JOIN users u ON u.id = v.actor_id WHERE v.interview_id=$1 ORDER BY v.at, v.id`, [id])).rows;
      return { items: rows.map((r) => ({ id: r.id, from: r.from_state, to: r.to_state, startsAt: r.starts_at, timezone: r.timezone,
                                          reason: r.reason, at: r.at, actor: r.actor })) };
    });
  });

  // ───────────── employer documents ─────────────
  app.get("/api/v1/employer-documents", async (req) => {
    const ctx = guard(req);
    const q = parse(docListQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const w = q.review === "pending" ? "WHERE d.review_state = 'pending' AND d.scan_state = 'passed'" : "";
      const rows = (await db.query(`SELECT ${DCOLS} ${DFROM} ${w} ORDER BY d.uploaded_at, d.id LIMIT $1`, [q.limit])).rows;
      return { items: rows.map(toDocument) };
    });
  });

  app.get("/api/v1/employer-requests/:id/documents", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await requestVisible(db, id);
      const rows = (await db.query(`SELECT ${DCOLS} ${DFROM} WHERE d.request_id=$1 ORDER BY d.kind, d.version_no DESC`, [id])).rows;
      return { items: rows.map(toDocument) };
    });
  });

  app.post("/api/v1/employer-requests/:id/documents", { bodyLimit: MAX_DOCUMENT_BYTES }, async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const q = parse(uploadQuery, req.query);
    const bytes = req.body;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      throw new HttpError(415, "document.unsupported_type", "Upload a PDF, JPEG or PNG file.");
    }
    const check = checkDocument(bytes); // from the bytes, never from the name or the declared type
    if (!check) throw new HttpError(422, "document.unsupported_type", "Only PDF, JPEG and PNG files are accepted.");
    const sha = createHash("sha256").update(bytes).digest("hex");
    const created = await withActor(deps.appPool, ctx.userId, async (db) => {
      const did = (await db.query("SELECT gb.add_employer_document($1,$2,$3,$4,$5,$6,$7,$8) AS id",
        [id, q.kind, safeFileName(q.fileName, q.kind, check.ext), check.contentType, sha, bytes, check.scan, check.note])
        .catch(mapDbError)).rows[0].id as string;
      return await oneDocument(db, did);
    });
    return reply.code(201).send(created);
  });

  app.post("/api/v1/employer-documents/:id/review", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(reviewBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.review_employer_document($1,$2,$3)", [id, b.action, b.reason ?? null]).catch(mapDbError);
      return oneDocument(db, id);
    });
  });

  app.get("/api/v1/employer-documents/:id/content", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const f = await withActor(deps.appPool, ctx.userId, async (db) =>
      (await db.query("SELECT * FROM gb.employer_document_content($1)", [id]).catch(mapDbError)).rows[0]);
    if (!f) throw notFound("Document");
    const ascii = String(f.file_name).replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    return reply
      .header("content-type", f.content_type)
      .header("content-disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.file_name)}`)
      .header("x-content-type-options", "nosniff")
      .header("cache-control", "no-store")
      .send(f.data);
  });
}
