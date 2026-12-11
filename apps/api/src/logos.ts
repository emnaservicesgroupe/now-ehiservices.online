import { createHash } from "node:crypto";
import sharp from "sharp";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { readImageInfo } from "./image-info";
import type { AuthContext } from "./auth";

// Logos for the company (legal entity), agencies, recruitment companies and employers. The database decides who may see
// or change which logo (gb.logo_allowed); this file checks the picture and makes the small version.

export const MAX_LOGO_BYTES = 2 * 1024 * 1024;
const MIN_LOGO_PX = 32;
export const LOGO_BOX = { width: 480, height: 160 } as const;
const params = z.strictObject({ kind: z.enum(["entity", "agency", "recruiter", "employer"]), id: z.uuid() });
type Row = Record<string, any>;

/** A PNG that fits 480×160 (never enlarged), transparency kept, metadata dropped. Null if the file does not decode. */
export async function makeSmallLogo(bytes: Buffer): Promise<Buffer | null> {
  try {
    return await sharp(bytes, { limitInputPixels: 50_000_000, failOn: "error" })
      .rotate()
      .resize({ width: LOGO_BOX.width, height: LOGO_BOX.height, fit: "inside", withoutEnlargement: true })
      .png({ compressionLevel: 9 })
      .toBuffer();
  } catch {
    return null;
  }
}

const latest = "SELECT id, sha256, data IS NOT NULL AS has, uploaded_at FROM logos WHERE subject_kind=$1 AND subject_id=$2 ORDER BY uploaded_at DESC, id DESC LIMIT 1";

export function registerLogoRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  const base = "/api/v1/logos";
  // The raw image/jpeg + image/png body parser is registered once, by the candidate photo routes.

  app.post(`${base}/:kind/:id`, async (req, reply) => {
    const ctx = guard(req);
    const { kind, id } = parse(params, req.params);
    const bytes = req.body;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new HttpError(415, "logo.unsupported_type", "Upload a PNG or JPEG image.");
    if (bytes.length > MAX_LOGO_BYTES) throw new HttpError(413, "logo.too_large", "The logo must be 2 MB or smaller.");
    const info = readImageInfo(bytes);
    if (!info) throw new HttpError(422, "logo.invalid", "This file is not a valid PNG or JPEG image.");
    if (String(req.headers["content-type"] ?? "").split(";")[0]?.trim() !== info.contentType) {
      throw new HttpError(422, "logo.type_mismatch", "The file content does not match its declared type.");
    }
    if (info.width < MIN_LOGO_PX || info.height < MIN_LOGO_PX) throw new HttpError(422, "logo.too_small", `The logo must be at least ${MIN_LOGO_PX}×${MIN_LOGO_PX} pixels.`, { min: MIN_LOGO_PX });
    const small = await makeSmallLogo(bytes);
    if (!small) throw new HttpError(422, "logo.invalid", "This file is not a valid PNG or JPEG image.");
    const sha = createHash("sha256").update(bytes).digest("hex");

    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const allowed = (await db.query("SELECT gb.logo_allowed($1,$2,false) AS see, gb.logo_allowed($1,$2,true) AS edit", [kind, id])).rows[0] as Row;
      if (!allowed.see) throw notFound("Record");
      if (!allowed.edit) throw new HttpError(403, "forbidden", "You may not change this logo.");
      const cur = (await db.query(latest, [kind, id])).rows[0] as Row | undefined;
      if (cur?.has && cur.sha256 === sha) return { status: 200, uploadedAt: cur.uploaded_at as string, replayed: true };
      const ins = await db.query(
        `INSERT INTO logos (subject_kind, subject_id, content_type, width, height, byte_size, sha256, data, small, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING uploaded_at`,
        [kind, id, info.contentType, info.width, info.height, bytes.length, sha, bytes, small, ctx.userId]);
      await db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,'logo.changed',$2,$3,$4,$5)",
        [ctx.userId, kind, id, JSON.stringify({ bytes: bytes.length, contentType: info.contentType }), req.id]);
      return { status: 201, uploadedAt: ins.rows[0].uploaded_at as string, replayed: false };
    });
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send({ kind, id, width: info.width, height: info.height, uploadedAt: out.uploadedAt });
  });

  app.delete(`${base}/:kind/:id`, async (req, reply) => {
    const ctx = guard(req);
    const { kind, id } = parse(params, req.params);
    await withActor(deps.appPool, ctx.userId, async (db) => {
      const allowed = (await db.query("SELECT gb.logo_allowed($1,$2,false) AS see, gb.logo_allowed($1,$2,true) AS edit", [kind, id])).rows[0] as Row;
      if (!allowed.see) throw notFound("Record");
      if (!allowed.edit) throw new HttpError(403, "forbidden", "You may not change this logo.");
      const cur = (await db.query(latest, [kind, id])).rows[0] as Row | undefined;
      if (!cur?.has) return; // nothing to remove: removing twice changes nothing
      await db.query("INSERT INTO logos (subject_kind, subject_id, uploaded_by) VALUES ($1,$2,$3)", [kind, id, ctx.userId]);
      await db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,'logo.removed',$2,$3,'{}',$4)",
        [ctx.userId, kind, id, req.id]);
    });
    return reply.code(204).send();
  });

  /** The small PNG (default) or, with ?size=original, the file as uploaded. 404 when there is no logo or the record is hidden. */
  app.get(`${base}/:kind/:id`, async (req, reply) => {
    const ctx = guard(req);
    const { kind, id } = parse(params, req.params);
    const original = (req.query as Record<string, unknown>)?.["size"] === "original";
    const r = (await withActor(deps.appPool, ctx.userId, (db) =>
      db.query("SELECT content_type, data, small FROM logos WHERE subject_kind=$1 AND subject_id=$2 ORDER BY uploaded_at DESC, id DESC LIMIT 1", [kind, id]))).rows[0] as Row | undefined;
    if (!r?.data) throw notFound("Logo");
    reply.header("cache-control", "private, no-cache");
    return original ? reply.header("content-type", r.content_type).send(r.data) : reply.header("content-type", "image/png").send(r.small);
  });
}
