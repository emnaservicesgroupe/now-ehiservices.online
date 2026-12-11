import { createHash } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { cleanFileName, DocumentRejected, inspectDocument } from "./document-file";
import type { AuthContext } from "./auth";

// Candidate documents (migration 0021). Versions are append-only; the database decides who may see, add or review them
// (document:view / document:upload / document:review, for that candidate). This file adds validation and friendly errors.

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export const DOCUMENT_KINDS = ["passport_scan", "visa", "residence_permit", "national_id", "driving_licence", "cv", "birth_certificate",
  "diploma", "experience_certificate", "professional_certificate", "employment_contract", "insurance", "ican", "other"] as const;

const idParam = z.strictObject({ id: z.uuid() });
const docParam = z.strictObject({ docId: z.uuid() });
const uploadQuery = z.strictObject({
  kind: z.enum(DOCUMENT_KINDS),
  name: z.string().max(400).optional(),
  expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v && v >= "1950-01-01" && v <= "2100-12-31";
  }, "must be a real date between 1950-01-01 and 2100-12-31").optional(),
});
const reviewBody = z.strictObject({ status: z.enum(["verified", "rejected", "needs_review"]), note: z.string().trim().min(1).max(1000).optional() })
  .refine((b) => b.status !== "rejected" || Boolean(b.note), { message: "A rejection needs a reason.", path: ["note"] });

type Row = Record<string, any>;
const audit = (db: PoolClient, actor: string, action: string, subjectId: string, detail: Record<string, unknown>, requestId: string) =>
  db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,$2,'candidate',$3,$4,$5)",
    [actor, action, subjectId, JSON.stringify(detail), requestId]);

const toItem = (r: Row) => ({
  id: r.id, kind: r.kind, version: r.version_no, contentType: r.content_type, byteSize: r.byte_size, originalName: r.original_name,
  expiresOn: r.expires_on ?? null, uploadedAt: r.uploaded_at, isLatest: r.is_latest === true,
  review: r.review_status ? { status: r.review_status, note: r.review_note ?? null, reviewedAt: r.reviewed_at } : null,
});

export function registerCandidateDocumentRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  // The browser sends the file as-is; what it really is gets decided from its bytes. The size limit is the upload route's bodyLimit.
  // Shared with employer documents (interviews.ts); each upload route sets its own bodyLimit, others keep the 1 MB default.
  if (!app.hasContentTypeParser("application/octet-stream")) app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  app.get("/api/v1/candidates/:id/documents", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const rows = (await withActor(deps.appPool, ctx.userId, (db) => db.query(
      `SELECT d.id, d.kind, d.version_no, d.content_type, d.byte_size, d.original_name, d.expires_on::text AS expires_on, d.uploaded_at,
              d.version_no = max(d.version_no) OVER (PARTITION BY d.kind) AS is_latest,
              r.status AS review_status, r.note AS review_note, r.reviewed_at
         FROM candidate_documents d
         LEFT JOIN LATERAL (SELECT status, note, reviewed_at FROM candidate_document_reviews x WHERE x.document_id = d.id ORDER BY x.reviewed_at DESC, x.id DESC LIMIT 1) r ON true
        WHERE d.candidate_id = $1 ORDER BY d.kind, d.version_no DESC`, [id]))).rows as Row[];
    return { items: rows.map(toItem) };
  });

  app.post("/api/v1/candidates/:id/documents", { bodyLimit: MAX_DOCUMENT_BYTES }, async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const q = parse(uploadQuery, req.query);
    const bytes = req.body;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new HttpError(415, "document.unsupported_type", "Upload a PDF, JPEG or PNG file.");
    let file;
    try { file = await inspectDocument(bytes); } catch (e) {
      if (!(e instanceof DocumentRejected)) throw e;
      const msg = {
        empty: ["document.unsupported_type", "Upload a PDF, JPEG or PNG file.", 415],
        unsupported: ["document.unsupported_type", "Only PDF, JPEG and PNG files are accepted.", 415],
        broken: ["document.invalid", "This file is damaged or incomplete. Scan or save it again and retry.", 422],
        active_content: ["document.active_content", "This PDF contains scripts or embedded files and cannot be stored. Save it as a plain PDF and retry.", 422],
      }[e.code] as [string, string, number];
      throw new HttpError(msg[2], msg[0], msg[1]);
    }
    const sha = createHash("sha256").update(bytes).digest("hex");
    const name = cleanFileName(q.name, `${q.kind}.${file.contentType === "application/pdf" ? "pdf" : file.contentType === "image/png" ? "png" : "jpg"}`);

    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      if (!(await db.query("SELECT 1 FROM candidates WHERE id=$1 AND archived_at IS NULL", [id])).rowCount) throw notFound("Candidate");
      // Two uploads of the same kind for the same candidate at once must get different version numbers.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`doc:${id}:${q.kind}`]);
      const latest = (await db.query("SELECT id, version_no, sha256 FROM candidate_documents WHERE candidate_id=$1 AND kind=$2 ORDER BY version_no DESC LIMIT 1", [id, q.kind])).rows[0] as Row | undefined;
      // The very same file again (double click, retry) changes nothing.
      if (latest && latest.sha256 === sha) return { status: 200, id: latest.id as string, version: latest.version_no as number, replayed: true };
      const ins = await db.query(
        `INSERT INTO candidate_documents (candidate_id, kind, version_no, content_type, byte_size, sha256, original_name, expires_on, data, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, version_no`,
        [id, q.kind, (latest?.version_no ?? 0) + 1, file.contentType, bytes.length, sha, name, q.expiresOn ?? null, bytes, ctx.userId]);
      await audit(db, ctx.userId, "candidate.document_added", id, { documentId: ins.rows[0].id, kind: q.kind, version: ins.rows[0].version_no, bytes: bytes.length }, req.id);
      return { status: 201, id: ins.rows[0].id as string, version: ins.rows[0].version_no as number, replayed: false };
    }).catch((e) => {
      // Row-level security refuses an insert the user may not make: say so plainly instead of a database error.
      if (e && typeof e === "object" && (e as { code?: string }).code === "42501") throw new HttpError(403, "auth.forbidden", "You do not have permission to add documents to this candidate.");
      throw e;
    });
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send({ id: out.id, kind: q.kind, version: out.version, contentType: file.contentType, byteSize: bytes.length, originalName: name });
  });

  app.get("/api/v1/documents/:docId", async (req, reply) => {
    const ctx = guard(req);
    const { docId } = parse(docParam, req.params);
    const r = (await withActor(deps.appPool, ctx.userId, async (db) => {
      const row = (await db.query("SELECT candidate_id, content_type, original_name, data, kind, version_no FROM candidate_documents WHERE id=$1", [docId])).rows[0] as Row | undefined;
      if (row) await audit(db, ctx.userId, "candidate.document_downloaded", row.candidate_id, { documentId: docId, kind: row.kind, version: row.version_no }, req.id);
      return row;
    })) as Row | undefined;
    if (!r) throw notFound("Document"); // missing or not visible: indistinguishable on purpose
    const ascii = r.original_name.replace(/[^\x20-\x7e]/g, "_");
    return reply
      .header("content-type", r.content_type)
      .header("content-disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(r.original_name)}`)
      .header("x-content-type-options", "nosniff")
      .header("cache-control", "private, no-store")
      .send(r.data);
  });

  app.post("/api/v1/documents/:docId/review", async (req, reply) => {
    const ctx = guard(req);
    const { docId } = parse(docParam, req.params);
    const body = parse(reviewBody, req.body);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const d = (await db.query("SELECT candidate_id, kind, version_no FROM candidate_documents WHERE id=$1", [docId])).rows[0] as Row | undefined;
      if (!d) throw notFound("Document");
      try {
        const ins = await db.query("INSERT INTO candidate_document_reviews (document_id, status, note, reviewed_by) VALUES ($1,$2,$3,$4) RETURNING reviewed_at", [docId, body.status, body.note ?? null, ctx.userId]);
        await audit(db, ctx.userId, "candidate.document_reviewed", d.candidate_id, { documentId: docId, kind: d.kind, version: d.version_no, status: body.status }, req.id);
        return { status: body.status, note: body.note ?? null, reviewedAt: ins.rows[0].reviewed_at as string };
      } catch (e) {
        if (e && typeof e === "object" && (e as { code?: string }).code === "42501") throw new HttpError(403, "auth.forbidden", "You do not have permission to review documents.");
        throw e;
      }
    });
    return reply.code(201).send(out);
  });
}
