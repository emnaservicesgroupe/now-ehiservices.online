import { randomBytes, randomUUID, scrypt, timingSafeEqual, createHash } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, forbidden, notFound, parse } from "./errors";
import { sha256Hex } from "./security";
import { assessPdf, cleanFileName, DocumentRejected, inspectDocument, PASSPORT_MAX_PAGES } from "./document-file";
import { ScannerUnavailable, type Scanner } from "./document-services";
import type { AuthContext } from "./auth";

// The candidate portal (migration 0043). A candidate signs in with the FILE NUMBER and a short access code that staff issue, sees where the
// file stands and sends the missing documents. What they send waits in a staging table until staff accept it: it never becomes a version of
// the file by itself and never replaces a verified document.
// Security shape: the code is shown to staff once and kept only as a scrypt hash; five wrong tries lock it; every sign-in failure answers the
// same; a session is an opaque 30-minute token (only its SHA-256 is stored) that carries no staff permission at all.

const MAX_FILE = 10 * 1024 * 1024;
const SESSION_MINUTES = 30;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I: easy to read out over the phone
export const PORTAL_KINDS = ["passport_scan", "visa", "residence_permit", "national_id", "driving_licence", "cv", "birth_certificate",
  "diploma", "experience_certificate", "professional_certificate"] as const;

const idParam = z.strictObject({ id: z.uuid() });
const uploadParam = z.strictObject({ uid: z.uuid() });
const issueBody = z.strictObject({ days: z.number().int().min(1).max(30).default(14) });
const loginBody = z.strictObject({ fileNo: z.string().trim().min(3).max(40), code: z.string().trim().min(6).max(40) });
const uploadQuery = z.strictObject({ kind: z.enum(PORTAL_KINDS), name: z.string().max(300).optional() });
const rejectBody = z.strictObject({ reason: z.string().trim().min(3).max(500) });

type Row = Record<string, any>;

// ── the access code ───────────────────────────────────────────────────────────────────────────────────
/** 10 characters from a 32-letter alphabet (50 bits), shown as XXXXX-XXXXX. */
export function newAccessCode(): string {
  const bytes = randomBytes(10);
  const raw = Array.from(bytes, (b) => ALPHABET[b % 32]!).join("");
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}
/** Whatever the candidate typed: any case, with or without the dash or spaces. */
export const normaliseCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 } as const;
const scryptAsync = (pw: string, salt: Buffer) => new Promise<Buffer>((resolve, reject) =>
  scrypt(pw, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }, (e, k) => (e ? reject(e) : resolve(k))));
export async function hashAccessCode(code: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(normaliseCode(code), salt);
  return `scrypt$${salt.toString("base64url")}$${key.toString("base64url")}`;
}
/** Constant-time comparison; also used against a dummy hash so an unknown file number costs the same time as a wrong code. */
export async function verifyAccessCode(code: string, stored: string): Promise<boolean> {
  const [alg, s, k] = stored.split("$");
  if (alg !== "scrypt" || !s || !k) return false;
  const want = Buffer.from(k, "base64url");
  const got = await scryptAsync(normaliseCode(code), Buffer.from(s, "base64url"));
  return want.length === got.length && timingSafeEqual(want, got);
}
const DUMMY_HASH = `scrypt$${Buffer.alloc(16, 7).toString("base64url")}$${Buffer.alloc(32, 9).toString("base64url")}`;

const audit = (db: PoolClient, actor: string, action: string, subject: string, detail: Record<string, unknown>, requestId: string) =>
  db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,$2,'candidate',$3,$4,$5)",
    [actor, action, subject, JSON.stringify(detail), requestId]);

const RULES: Record<string, [number, string, string]> = {
  "rule.portal_days": [422, "validation.failed", "Choose between 1 and 30 days."],
  "rule.portal_upload_decided": [409, "rule.portal_upload_decided", "This file was already decided."],
  "rule.portal_upload_document": [409, "rule.portal_upload_document", "The document could not be linked to this file."],
  "rule.portal_reject_reason": [422, "validation.failed", "Say why the file is rejected."],
  "rule.portal_upload_limit": [429, "portal.upload_limit", "Too many files are waiting or were sent today. Please try again tomorrow or contact the office."],
  "rule.portal_closed": [401, "portal.closed", "Your session has ended. Please sign in again."],
  "rule.candidate_archived": [409, "rule.candidate_archived", "This candidate file is archived."],
};
const mapDbError = (e: any): never => {
  if (e?.code === "P0002") throw notFound("Candidate");
  if (e?.code === "P0001" && RULES[e.hint]) { const [s, c, m] = RULES[e.hint]!; throw new HttpError(s, c, m); }
  if (e?.code === "42501") throw new HttpError(403, "auth.forbidden", "You do not have permission to add documents to this candidate.");
  throw e;
};

export function registerPortalRoutes(
  app: FastifyInstance,
  deps: { appPool: Pool; publicRateLimit: number; allowedOrigins: readonly string[]; scanner?: Scanner | undefined },
  guard: (req: any) => AuthContext,
) {
  if (!app.hasContentTypeParser("application/octet-stream")) app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  // ═══ staff side ═══════════════════════════════════════════════════════════════════════════════════
  app.get("/api/v1/candidates/:id/portal", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const access = (await db.query("SELECT gb.portal_info($1) AS i", [id])).rows[0]?.i ?? null;
      const uploads = (await db.query(
        `SELECT id, kind, original_name, content_type, byte_size, uploaded_at, status, reject_reason, scan_result, quality
           FROM candidate_portal_uploads WHERE candidate_id = $1 ORDER BY uploaded_at DESC LIMIT 100`, [id])).rows;
      return {
        access,
        uploads: uploads.map((u) => ({ id: u.id, kind: u.kind, name: u.original_name, contentType: u.content_type, byteSize: u.byte_size, uploadedAt: u.uploaded_at,
          status: u.status, rejectReason: u.reject_reason, scanned: u.scan_result === "clean", pages: u.quality?.pages ?? null })),
      };
    });
  });

  app.post("/api/v1/candidates/:id/portal/access", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(issueBody, req.body ?? {});
    const code = newAccessCode();
    const codeHash = await hashAccessCode(code);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const until = (await db.query("SELECT gb.portal_issue($1,$2,$3) AS u", [id, codeHash, b.days])).rows[0].u;
      const fileNo = (await db.query("SELECT file_no FROM candidates WHERE id=$1", [id])).rows[0]?.file_no as string | undefined;
      return { until, fileNo: fileNo ?? null };
    }).catch(mapDbError);
    return reply.code(201).header("cache-control", "no-store").send({ code, fileNo: out.fileNo, expiresAt: out.until });
  });

  app.post("/api/v1/candidates/:id/portal/access/revoke", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    await withActor(deps.appPool, ctx.userId, (db) => db.query("SELECT gb.portal_revoke($1)", [id])).catch(mapDbError);
    return { ok: true };
  });

  // Staff open a staged file (the same permission as reading the candidate's documents). Opening is logged.
  app.get("/api/v1/portal-uploads/:uid/file", async (req, reply) => {
    const ctx = guard(req);
    const { uid } = parse(uploadParam, req.params);
    const row = await withActor(deps.appPool, ctx.userId, async (db) => {
      const r = (await db.query("SELECT candidate_id, kind, content_type, original_name, data FROM candidate_portal_uploads WHERE id=$1", [uid])).rows[0] as Row | undefined;
      if (!r) throw notFound("File");
      await audit(db, ctx.userId, "candidate.portal_upload_viewed", r.candidate_id, { uploadId: uid, kind: r.kind }, req.id);
      return r;
    });
    const disp = `inline; filename="${String(row.original_name).replace(/[^A-Za-z0-9._-]/g, "_")}"`;
    return reply.header("content-type", row.content_type).header("content-disposition", disp).header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff").header("content-security-policy", "default-src 'none'; sandbox").send(row.data);
  });

  // Accept = the staff member adds it to the file as a NEW version (needs document:upload) and the staged row records which one.
  app.post("/api/v1/portal-uploads/:uid/accept", async (req) => {
    const ctx = guard(req);
    const { uid } = parse(uploadParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const u = (await db.query("SELECT * FROM candidate_portal_uploads WHERE id=$1", [uid])).rows[0] as Row | undefined;
      if (!u) throw notFound("File");
      if (u.status !== "pending") throw new HttpError(409, "rule.portal_upload_decided", "This file was already decided.");
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`doc:${u.candidate_id}:${u.kind}`]);
      const latest = (await db.query("SELECT version_no FROM candidate_documents WHERE candidate_id=$1 AND kind=$2 ORDER BY version_no DESC LIMIT 1", [u.candidate_id, u.kind])).rows[0];
      const docId = randomUUID();
      await db.query(
        `INSERT INTO candidate_documents (id, candidate_id, kind, version_no, content_type, byte_size, sha256, original_name, data, scan_result, scan_engine, scanned_at, uploaded_by, quality)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [docId, u.candidate_id, u.kind, (latest?.version_no ?? 0) + 1, u.content_type, u.byte_size, u.sha256, u.original_name, u.data, u.scan_result, u.scan_engine,
          u.scan_result ? u.uploaded_at : null, ctx.userId, u.quality ? JSON.stringify(u.quality) : null]).catch(mapDbError);
      await db.query("SELECT gb.portal_decide_upload($1, true, NULL, $2)", [uid, docId]).catch(mapDbError);
      await audit(db, ctx.userId, "candidate.document_added", u.candidate_id, { documentId: docId, kind: u.kind, via: "candidate_portal", uploadId: uid }, req.id);
      return { ok: true, documentId: docId };
    });
  });

  app.post("/api/v1/portal-uploads/:uid/reject", async (req) => {
    const ctx = guard(req);
    const { uid } = parse(uploadParam, req.params);
    const b = parse(rejectBody, req.body);
    await withActor(deps.appPool, ctx.userId, (db) => db.query("SELECT gb.portal_decide_upload($1, false, $2, NULL)", [uid, b.reason])).catch(mapDbError);
    return { ok: true };
  });

  // ═══ the candidate's side (public) ════════════════════════════════════════════════════════════════
  // Every write from the portal carries the CSRF header and comes from an allowed origin (same rule as the other public forms).
  const writeGuard = (req: { headers: Record<string, unknown> }) => {
    if (req.headers["x-gb-csrf"] !== "1") throw forbidden("csrf.missing", "Missing CSRF header.");
    const origin = req.headers["origin"];
    if (typeof origin === "string" && !deps.allowedOrigins.includes(origin)) throw forbidden("csrf.origin", "Origin not allowed.");
  };
  const loginLimit = { config: { rateLimit: { max: Math.max(5, deps.publicRateLimit), timeWindow: "1 minute" } } };
  const relaxed = { config: { rateLimit: { max: deps.publicRateLimit * 10, timeWindow: "1 minute" } } };
  const strict = { config: { rateLimit: { max: deps.publicRateLimit, timeWindow: "1 minute" } } };
  const noStore = (reply: { header: (k: string, v: string) => unknown }) => { reply.header("cache-control", "no-store"); reply.header("x-robots-tag", "noindex"); };
  const tokenOf = (req: { headers: Record<string, unknown> }): string => {
    const t = req.headers["x-portal-token"];
    if (typeof t !== "string" || !/^[A-Za-z0-9_-]{32,64}$/.test(t)) throw new HttpError(401, "portal.closed", "Your session has ended. Please sign in again.");
    return sha256Hex(t);
  };
  const generic = () => new HttpError(401, "portal.bad_credentials", "The file number or the access code is not right. Check them, or ask the office for a new code.");

  app.post("/api/v1/public/portal/login", loginLimit, async (req, reply) => {
    writeGuard(req);
    const b = parse(loginBody, req.body);
    noStore(reply);
    const rows = (await deps.appPool.query("SELECT access_id, candidate_id, code_hash, usable FROM gb.portal_lookup($1)", [b.fileNo])).rows as Row[];
    // Always do the same amount of work, whether or not the file number exists.
    const targets = rows.length ? rows : [{ access_id: null, code_hash: DUMMY_HASH, usable: false }];
    let matched: Row | null = null;
    for (const r of targets) {
      const ok = await verifyAccessCode(b.code, r.code_hash as string);
      if (ok && r.usable === true && !matched) matched = r;
      else if (!ok && r.access_id && r.usable === true) await deps.appPool.query("SELECT gb.portal_fail($1)", [r.access_id]);
    }
    if (!matched) throw generic();
    const token = randomBytes(32).toString("base64url");
    const until = (await deps.appPool.query("SELECT gb.portal_open($1,$2,$3) AS u", [matched.access_id, sha256Hex(token), SESSION_MINUTES]).catch(() => { throw generic(); })).rows[0].u;
    return reply.code(200).send({ token, expiresAt: until });
  });

  app.get("/api/v1/public/portal/me", relaxed, async (req, reply) => {
    const r = (await deps.appPool.query("SELECT gb.portal_overview($1) AS o", [tokenOf(req)])).rows[0]?.o;
    if (!r) throw new HttpError(401, "portal.closed", "Your session has ended. Please sign in again.");
    noStore(reply);
    return reply.send(r);
  });

  app.post("/api/v1/public/portal/logout", relaxed, async (req, reply) => {
    writeGuard(req);
    await deps.appPool.query("SELECT gb.portal_close($1)", [tokenOf(req)]);
    noStore(reply);
    return reply.send({ ok: true });
  });

  app.post("/api/v1/public/portal/documents", { ...strict, bodyLimit: MAX_FILE }, async (req, reply) => {
    writeGuard(req);
    const th = tokenOf(req);
    const q = parse(uploadQuery, req.query);
    const bytes = req.body;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new HttpError(415, "document.unsupported_type", "Upload a PDF, JPEG or PNG file.");
    // A dead session is refused before the file is looked at.
    if (!(await deps.appPool.query("SELECT gb.portal_session($1) AS c", [th])).rows[0]?.c) throw new HttpError(401, "portal.closed", "Your session has ended. Please sign in again.");
    let file;
    try { file = await inspectDocument(bytes); } catch (e) {
      if (!(e instanceof DocumentRejected)) throw e;
      const msg = {
        empty: ["document.unsupported_type", "Upload a PDF, JPEG or PNG file.", 415],
        unsupported: ["document.unsupported_type", "Only PDF, JPEG and PNG files are accepted.", 415],
        broken: ["document.invalid", "This file is damaged or incomplete. Scan or save it again and retry.", 422],
        active_content: ["document.active_content", "This PDF contains scripts or embedded files and cannot be accepted. Save it as a plain PDF and retry.", 422],
        encrypted: ["document.pdf_encrypted", "This PDF is password-protected or encrypted, so it cannot be checked. Save an unprotected copy and retry.", 422],
      }[e.code] as [string, string, number];
      throw new HttpError(msg[2], msg[0], msg[1]);
    }
    if (q.kind === "passport_scan" && file.contentType !== "application/pdf")
      throw new HttpError(422, "document.passport_pdf_only", "A passport must be uploaded as a scanned PDF from a scanner or printer. Photos taken with a phone camera are not accepted.");
    const quality = file.contentType === "application/pdf" ? assessPdf(bytes) : null;
    if (q.kind === "passport_scan" && quality?.pages != null && quality.pages > PASSPORT_MAX_PAGES)
      throw new HttpError(422, "document.passport_too_many_pages", `A passport scan has at most ${PASSPORT_MAX_PAGES} pages. This file has ${quality.pages}; scan only the passport.`);
    let engine: string | null = null;
    if (deps.scanner) {
      let res;
      try { res = await deps.scanner.scan(bytes); } catch (e) {
        if (e instanceof ScannerUnavailable) throw new HttpError(503, "document.scan_unavailable", "The virus check is not available right now, so the file was not stored. Try again in a few minutes.");
        throw e;
      }
      if (res.status === "infected") throw new HttpError(422, "document.infected", "The virus check found a threat in this file, so it was not stored.");
      engine = res.engine;
    }
    const sha = createHash("sha256").update(bytes).digest("hex");
    const name = cleanFileName(q.name, `${q.kind}.${file.contentType === "application/pdf" ? "pdf" : file.contentType === "image/png" ? "png" : "jpg"}`);
    const out = (await deps.appPool.query("SELECT gb.portal_stage_upload($1,$2,$3,$4,$5,$6,$7,$8) AS r",
      [th, q.kind, name, file.contentType, sha, bytes, quality ? JSON.stringify(quality) : null, engine]).catch(mapDbError)).rows[0].r as { id: string; replayed: boolean };
    noStore(reply);
    return reply.code(out.replayed ? 200 : 201).send({ id: out.id, kind: q.kind, status: "pending", byteSize: bytes.length, name });
  });
}
