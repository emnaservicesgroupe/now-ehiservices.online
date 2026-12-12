import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { assessPdf, cleanFileName, DocumentRejected, inspectDocument, PASSPORT_MAX_PAGES } from "./document-file";
import { ScannerUnavailable, StoreUnavailable, type FileStore, type Scanner } from "./document-services";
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
  expiresOn: r.expires_on ?? null, uploadedAt: r.uploaded_at, isLatest: r.is_latest === true, scanResult: r.scan_result ?? null, quality: r.quality ?? null,
  review: r.review_status ? { status: r.review_status, note: r.review_note ?? null, reviewedAt: r.reviewed_at } : null,
});

export type DocumentDeps = { appPool: Pool; scanner?: Scanner | undefined; fileStore?: FileStore | undefined };

export function registerCandidateDocumentRoutes(app: FastifyInstance, deps: DocumentDeps, guard: (req: any) => AuthContext) {
  // The browser sends the file as-is; what it really is gets decided from its bytes. The size limit is the upload route's bodyLimit.
  // Shared with employer documents (interviews.ts), logos and the employer portal; each upload route sets its own bodyLimit.
  if (!app.hasContentTypeParser("application/octet-stream")) app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  app.get("/api/v1/candidates/:id/documents", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const rows = (await withActor(deps.appPool, ctx.userId, (db) => db.query(
      `SELECT d.id, d.kind, d.version_no, d.content_type, d.byte_size, d.original_name, d.expires_on::text AS expires_on, d.uploaded_at,
              d.version_no = max(d.version_no) OVER (PARTITION BY d.kind) AS is_latest, d.scan_result, d.quality,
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
        encrypted: ["document.pdf_encrypted", "This PDF is password-protected or encrypted, so it cannot be checked. Save an unprotected copy and retry.", 422],
      }[e.code] as [string, string, number];
      throw new HttpError(msg[2], msg[0], msg[1]);
    }
    // A passport must be a scanned PDF (decided by the owner): a phone-camera photo is refused whatever its name says.
    // The type comes from the file's own bytes, never from its name or the upload header.
    if (q.kind === "passport_scan" && file.contentType !== "application/pdf")
      throw new HttpError(422, "document.passport_pdf_only", "A passport must be uploaded as a scanned PDF from a scanner or printer. Photos taken with a phone camera are not accepted.");
    const quality = file.contentType === "application/pdf" ? assessPdf(bytes) : null;
    if (q.kind === "passport_scan" && quality?.pages != null && quality.pages > PASSPORT_MAX_PAGES)
      throw new HttpError(422, "document.passport_too_many_pages", `A passport scan has at most ${PASSPORT_MAX_PAGES} pages. This file has ${quality.pages}; scan only the passport.`);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const name = cleanFileName(q.name, `${q.kind}.${file.contentType === "application/pdf" ? "pdf" : file.contentType === "image/png" ? "png" : "jpg"}`);
    const rls = (e: unknown) => {
      // Row-level security refuses an insert the user may not make: say so plainly instead of a database error.
      if (e && typeof e === "object" && (e as { code?: string }).code === "42501") throw new HttpError(403, "auth.forbidden", "You do not have permission to add documents to this candidate.");
      throw e;
    };

    // 1. Cheap checks first, so a stranger's file is never scanned or stored: the candidate must be visible and the user allowed to add documents.
    //    The same file again (double click, retry) changes nothing.
    const pre = await withActor(deps.appPool, ctx.userId, async (db) => {
      const c = (await db.query(
        `SELECT gb.has_scope('document:upload', c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate') AS ok
           FROM candidates c WHERE c.id = $1 AND c.archived_at IS NULL`, [id])).rows[0] as Row | undefined;
      if (!c) throw notFound("Candidate");
      if (c.ok !== true) throw new HttpError(403, "auth.forbidden", "You do not have permission to add documents to this candidate.");
      return (await db.query("SELECT id, version_no, sha256 FROM candidate_documents WHERE candidate_id=$1 AND kind=$2 ORDER BY version_no DESC LIMIT 1", [id, q.kind])).rows[0] as Row | undefined;
    });
    if (pre && pre.sha256 === sha) {
      reply.header("Idempotency-Replayed", "true");
      return reply.code(200).send({ id: pre.id, kind: q.kind, version: pre.version_no, contentType: file.contentType, byteSize: bytes.length, originalName: name });
    }

    // 2. Antivirus. An infected file is refused and never stored; an unanswered scan refuses the upload too (fail closed).
    let scan: { engine: string } | null = null;
    if (deps.scanner) {
      let result;
      try { result = await deps.scanner.scan(bytes); } catch (e) {
        if (e instanceof ScannerUnavailable) throw new HttpError(503, "document.scan_unavailable", "The virus check is not available right now, so the file was not stored. Try again in a few minutes.");
        throw e;
      }
      if (result.status === "infected") {
        // Kept as evidence (who tried, which file, which signature) without keeping the file itself.
        await withActor(deps.appPool, ctx.userId, (db) => audit(db, ctx.userId, "candidate.document_infected_blocked", id,
          { kind: q.kind, sha256: sha, bytes: bytes.length, engine: result.engine, signature: result.signature, originalName: name }, req.id));
        throw new HttpError(422, "document.infected", "The virus check found a threat in this file, so it was not stored.");
      }
      scan = { engine: result.engine };
    }

    // 3. Store. With a file store the bytes go to the private bucket first; the database row then points at them.
    const docId = randomUUID();
    const key = deps.fileStore ? `candidates/${id}/documents/${docId}` : null;
    if (deps.fileStore && key) {
      try { await deps.fileStore.put(key, bytes, file.contentType); } catch (e) {
        if (e instanceof StoreUnavailable) throw new HttpError(503, "document.store_unavailable", "The file store is not available right now, so the file was not saved. Try again in a few minutes.");
        throw e;
      }
    }
    let out;
    try {
      out = await withActor(deps.appPool, ctx.userId, async (db) => {
        // Two uploads of the same kind for the same candidate at once must get different version numbers.
        await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`doc:${id}:${q.kind}`]);
        const latest = (await db.query("SELECT id, version_no, sha256 FROM candidate_documents WHERE candidate_id=$1 AND kind=$2 ORDER BY version_no DESC LIMIT 1", [id, q.kind])).rows[0] as Row | undefined;
        if (latest && latest.sha256 === sha) return { status: 200, id: latest.id as string, version: latest.version_no as number, replayed: true };
        const ins = await db.query(
          `INSERT INTO candidate_documents (id, candidate_id, kind, version_no, content_type, byte_size, sha256, original_name, expires_on, data, storage_key, scan_result, scan_engine, scanned_at, uploaded_by, quality)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id, version_no`,
          [docId, id, q.kind, (latest?.version_no ?? 0) + 1, file.contentType, bytes.length, sha, name, q.expiresOn ?? null, key ? null : bytes, key,
            scan ? "clean" : null, scan?.engine ?? null, scan ? new Date() : null, ctx.userId, quality ? JSON.stringify(quality) : null]);
        await audit(db, ctx.userId, "candidate.document_added", id, { documentId: ins.rows[0].id, kind: q.kind, version: ins.rows[0].version_no, bytes: bytes.length, scanned: Boolean(scan), stored: key ? "file-store" : "database" }, req.id);
        return { status: 201, id: ins.rows[0].id as string, version: ins.rows[0].version_no as number, replayed: false };
      });
    } catch (e) {
      if (deps.fileStore && key) await deps.fileStore.remove(key).catch(() => undefined); // do not leave an unreferenced object behind
      return rls(e);
    }
    if (out.replayed && deps.fileStore && key) await deps.fileStore.remove(key).catch(() => undefined); // lost a race with an identical upload
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send({ id: out.id, kind: q.kind, version: out.version, contentType: file.contentType, byteSize: bytes.length, originalName: name });
  });

  app.get("/api/v1/documents/:docId", async (req, reply) => {
    const ctx = guard(req);
    const { docId } = parse(docParam, req.params);
    const r = (await withActor(deps.appPool, ctx.userId, async (db) => {
      const row = (await db.query("SELECT candidate_id, content_type, original_name, data, storage_key, sha256, kind, version_no FROM candidate_documents WHERE id=$1", [docId])).rows[0] as Row | undefined;
      if (row) await audit(db, ctx.userId, "candidate.document_downloaded", row.candidate_id, { documentId: docId, kind: row.kind, version: row.version_no }, req.id);
      return row;
    })) as Row | undefined;
    if (!r) throw notFound("Document"); // missing or not visible: indistinguishable on purpose
    let body: Buffer = r.data;
    if (r.storage_key) {
      if (!deps.fileStore) throw new HttpError(503, "document.store_unavailable", "The file store is not available right now. Try again in a few minutes.");
      try { body = await deps.fileStore.get(r.storage_key); } catch (e) {
        if (e instanceof StoreUnavailable) throw new HttpError(503, "document.store_unavailable", "The file store is not available right now. Try again in a few minutes.");
        throw e;
      }
      // What comes back must be exactly what was stored; anything else is never handed to a user.
      if (createHash("sha256").update(body).digest("hex") !== r.sha256) throw new HttpError(502, "document.integrity", "The stored file does not match its checksum, so it was not sent. Tell the administrator.");
    }
    const ascii = r.original_name.replace(/[^\x20-\x7e]/g, "_");
    return reply
      .header("content-type", r.content_type)
      .header("content-disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(r.original_name)}`)
      .header("x-content-type-options", "nosniff")
      .header("cache-control", "private, no-store")
      .send(body);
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
