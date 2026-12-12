import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { checkDocument, safeFileName } from "./document-check";
import { MAX_DOCUMENT_BYTES } from "./interviews";
import { sha256Hex } from "./security";
import type { AuthContext } from "./auth";

// Bulk share to an employer (item 9). Staff send up to 20 candidates in one secret link that expires; e-mail and phone are
// hidden unless they choose otherwise. The link's token is shown once and only its SHA-256 is stored. The employer's page
// needs no login and shows a fixed, read-only profile; unknown, expired and revoked links all answer the same 404.

const idParam = z.strictObject({ id: z.uuid() });
const createBody = z.strictObject({
  legalEntityId: z.uuid(), employerId: z.uuid(), candidateIds: z.array(z.uuid()).min(1).max(20),
  hideContacts: z.boolean().default(true), note: z.string().trim().max(500).optional(), days: z.number().int().min(1).max(60).default(14),
});
const listQuery = z.strictObject({ legalEntityId: z.uuid() });
const tokenParam = z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{32,64}$/) });
const thumbParam = tokenParam.extend({ candidateId: z.uuid() });
const selectBody = z.strictObject({ candidateId: z.uuid(), comment: z.string().trim().max(1000).optional() });
const portalUploadParam = tokenParam.extend({ requestId: z.uuid() });
const portalUploadQuery = z.strictObject({ kind: z.enum(["contract", "visa", "work_permit", "other"]), fileName: z.string().max(160).optional() });

type Row = Record<string, any>;
const shareRow = (r: Row) => ({
  id: r.id, employer: { id: r.employer_id, name: r.employer_name }, hideContacts: r.hide_contacts, note: r.note, expiresAt: r.expires_at,
  createdAt: r.created_at, createdByName: r.created_by_name, revokedAt: r.revoked_at, candidates: r.candidates ?? [],
  views: Number(r.views), lastViewedAt: r.last_viewed_at,
  state: r.revoked_at ? "revoked" : new Date(r.expires_at).getTime() <= Date.now() ? "expired" : "active",
});

export function registerCandidateShareRoutes(app: FastifyInstance, deps: { appPool: Pool; publicRateLimit: number }, guard: (req: any) => AuthContext) {
  app.post("/api/v1/candidate-shares", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(createBody, req.body);
    const token = randomBytes(24).toString("base64url");
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.create_candidate_share($1,$2,$3,$4,$5,$6,$7) AS id",
        [b.legalEntityId, b.employerId, b.candidateIds, b.hideContacts, b.note ?? null, b.days, sha256Hex(token)])).rows[0].id as string;
      const row = (await db.query("SELECT * FROM gb.list_candidate_shares($1) WHERE id = $2", [b.legalEntityId, id])).rows[0];
      return { ...shareRow(row), token };
    }).catch(async (e: any) => {
      // D-45: the database refuses a link that holds anyone without a live consent. Say whose, so staff know where to record it.
      if (e?.code === "P0001" && e?.hint === "rule.consent_missing") {
        const files = await withActor(deps.appPool, ctx.userId, async (db) =>
          (await db.query("SELECT c.file_no FROM candidates c WHERE c.id = ANY(gb.share_consent_gaps($1,$2)) ORDER BY c.file_no", [b.employerId, b.candidateIds])).rows.map((r) => r.file_no as string));
        throw new HttpError(409, "rule.consent_missing", `No recorded consent for this employer: ${files.join(", ")}.`, { fileNos: files });
      }
      throw e;
    });
    return reply.code(201).send(out);
  });

  app.get("/api/v1/candidate-shares", async (req) => {
    const ctx = guard(req);
    const q = parse(listQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      items: (await db.query("SELECT * FROM gb.list_candidate_shares($1)", [q.legalEntityId])).rows.map(shareRow),
    }));
  });

  app.post("/api/v1/candidate-shares/:id/revoke", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.revoke_candidate_share($1)", [id]);
      return { id, revoked: true };
    });
  });

  // ── public: the employer's page ────────────────────────────────────────────────────────────────────────────────
  const limit = { config: { rateLimit: { max: deps.publicRateLimit * 10, timeWindow: "1 minute" } } };
  app.get("/api/v1/public/shares/:token", limit, async (req, reply) => {
    const { token } = parse(tokenParam, req.params);
    const r = (await deps.appPool.query("SELECT gb.open_candidate_share($1) AS s", [sha256Hex(token)])).rows[0]?.s;
    if (!r) throw notFound("Link");
    return reply.header("cache-control", "no-store").header("x-robots-tag", "noindex").send(r);
  });
  app.get("/api/v1/public/shares/:token/photo/:candidateId", limit, async (req, reply) => {
    const { token, candidateId } = parse(thumbParam, req.params);
    const r = (await deps.appPool.query("SELECT gb.candidate_share_thumb($1,$2) AS t", [sha256Hex(token), candidateId])).rows[0]?.t;
    if (!r) throw notFound("Photo");
    return reply.header("content-type", "image/jpeg").header("cache-control", "private, max-age=300").send(r);
  });

  // Employer portal (item 11): the same secret link lets the employer select candidates and send contract / visa files.
  if (!app.hasContentTypeParser("application/octet-stream")) app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
  app.get("/api/v1/public/shares/:token/requests", limit, async (req, reply) => {
    const { token } = parse(tokenParam, req.params);
    const r = (await deps.appPool.query("SELECT gb.portal_requests($1) AS r", [sha256Hex(token)])).rows[0]?.r;
    if (!r) throw notFound("Link");
    return reply.header("cache-control", "no-store").send({ items: r });
  });
  app.post("/api/v1/public/shares/:token/select", limit, async (req, reply) => {
    const { token } = parse(tokenParam, req.params);
    const b = parse(selectBody, req.body);
    const id = (await deps.appPool.query("SELECT gb.portal_select($1,$2,$3) AS id", [sha256Hex(token), b.candidateId, b.comment ?? null])).rows[0].id as string;
    return reply.code(201).send({ id });
  });
  app.post("/api/v1/public/shares/:token/requests/:requestId/documents", { ...limit, bodyLimit: MAX_DOCUMENT_BYTES }, async (req, reply) => {
    const { token, requestId } = parse(portalUploadParam, req.params);
    const q = parse(portalUploadQuery, req.query);
    const bytes = req.body;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new HttpError(415, "document.unsupported_type", "Upload a PDF, JPEG or PNG file.");
    const check = checkDocument(bytes); // from the bytes, never from the name or the declared type
    if (!check) throw new HttpError(422, "document.unsupported_type", "Only PDF, JPEG and PNG files are accepted.");
    const sha = createHash("sha256").update(bytes).digest("hex");
    const id = (await deps.appPool.query("SELECT gb.portal_add_document($1,$2,$3,$4,$5,$6,$7,$8,$9) AS id",
      [sha256Hex(token), requestId, q.kind, safeFileName(q.fileName, q.kind, check.ext), check.contentType, sha, bytes, check.scan, check.note])).rows[0].id as string;
    return reply.code(201).send({ id, scan: check.scan });
  });
}
