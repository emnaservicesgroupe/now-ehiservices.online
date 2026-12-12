import { createHash } from "node:crypto";
import { z } from "zod";
import JSZip from "jszip";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, parse } from "./errors";
import { buildIForm } from "./i-form";
import type { AuthContext } from "./auth";

// The owner's company details and the replaceable I-Form template (migration 0047). Only the owner changes either; staff read the details
// (for the printed documents), visitors read the contact lines only, and every filled I-Form says which template version it used.
// An uploaded template is refused unless the CRM can fill it in: it is test-filled with made-up data before it is stored.

export const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const MAX_TEMPLATE_BYTES = 5 * 1024 * 1024;
const MAX_DOCUMENT_XML = 10 * 1024 * 1024;

const entityQuery = z.strictObject({ legalEntityId: z.uuid() });
const idParam = z.strictObject({ id: z.uuid() });
const text = (max: number) => z.string().trim().max(max).optional();
const phone = z.string().trim().regex(/^\+[0-9][0-9 ]{5,19}$/, "Use the international form, for example +355 68 000 0000");
const profileBody = z.strictObject({
  legalEntityId: z.uuid(), version: z.number().int().min(0),
  legalName: text(160), registrationNo: text(60), taxNo: text(60), address: text(200), city: text(120),
  email: z.union([z.literal(""), z.email().max(160)]).optional(), phone: z.union([z.literal(""), phone]).optional(),
  whatsapp: z.union([z.literal(""), phone]).optional(), website: z.union([z.literal(""), z.string().trim().max(200).regex(/^https:\/\/\S+$/, "Start with https://")]).optional(),
});
const uploadQuery = z.strictObject({ legalEntityId: z.uuid(), official: z.enum(["true", "false"]).default("false"), note: z.string().trim().max(300).optional() });
const builtinBody = z.strictObject({ legalEntityId: z.uuid() });

type Row = Record<string, any>;
const toProfile = (r: Row | undefined) => (r ? {
  legalName: r.legal_name, registrationNo: r.registration_no, taxNo: r.tax_no, address: r.address, city: r.city, email: r.email,
  phone: r.phone, whatsapp: r.whatsapp, website: r.website, version: r.version, updatedAt: r.updated_at,
} : null);

/** Fills the candidate-independent sample the same way a real download does. Anything the CRM cannot place makes the template unusable. */
export async function checkTemplate(buf: Buffer): Promise<void> {
  const bad = (message: string): never => { throw new HttpError(422, "iform.template_invalid", message); };
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) bad("This is not a Word (.docx) file.");
  let zip: JSZip;
  try { zip = await JSZip.loadAsync(buf); } catch { return bad("This is not a readable Word (.docx) file."); }
  const names = Object.keys(zip.files);
  if (names.length > 300) bad("This Word file has too many parts.");
  if (names.some((n) => /vbaProject\.bin$/i.test(n) || /^word\/(activeX|embeddings)\//i.test(n))) bad("A template cannot contain macros or embedded objects.");
  const doc = zip.file("word/document.xml");
  if (!doc) return bad("This is not a Word (.docx) file.");
  if ((await doc.async("nodebuffer")).length > MAX_DOCUMENT_XML) bad("This Word file is too large to read safely.");
  const ct = await zip.file("[Content_Types].xml")?.async("string");
  if (ct && /macroEnabled/i.test(ct)) bad("A template cannot contain macros.");
  try {
    await buildIForm(buf, { givenNames: "Test", familyName: "Candidate", fatherName: "Test", motherName: "Test", age: 30, photo: null });
  } catch (e) {
    bad(`The CRM cannot fill this form: ${e instanceof Error ? e.message.replace(/^I-Form template: /, "") : "unknown problem"}. Rows needed: Name / Surname, Passport copy and photo, Father's name, Mother's name.`);
  }
}

export function registerCompanyRoutes(app: FastifyInstance, deps: { appPool: Pool; authPool: Pool; publicRateLimit: number }, guard: (req: any) => AuthContext) {
  const audit = (db: any, ctx: AuthContext, req: any, action: string, type: string, id: string, detail: object) =>
    db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,$2,$3,$4,$5,$6)",
      [ctx.userId, action, type, id, JSON.stringify(detail), req.id]);
  const ownerOnly = (ctx: AuthContext) => { if (!ctx.isOwner) throw new HttpError(403, "auth.forbidden", "Only the owner can do this."); };

  // ── company details
  app.get("/api/v1/company-profile", async (req) => {
    const ctx = guard(req);
    const q = parse(entityQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const e = (await deps.authPool.query("SELECT name FROM legal_entities WHERE id = $1", [q.legalEntityId])).rows[0] as Row | undefined;
      const p = (await db.query("SELECT * FROM company_profile WHERE legal_entity_id = $1", [q.legalEntityId])).rows[0] as Row | undefined;
      return { entityName: e?.name ?? null, profile: toProfile(p) };
    });
  });
  app.put("/api/v1/company-profile", async (req) => {
    const ctx = guard(req);
    ownerOnly(ctx);
    const b = parse(profileBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const version = (await db.query("SELECT gb.company_profile_set($1,$2,$3) AS v", [b.legalEntityId, JSON.stringify(b), b.version]).catch((e: any) => {
        if (e?.code === "P0001" && e.hint === "conflict.version") throw new HttpError(409, "conflict.version", "The details were changed by someone else.", { currentVersion: Number(e.detail) });
        throw e;
      })).rows[0].v as number;
      // Which fields were set, never their values: registration and tax numbers do not go into the log.
      await audit(db, ctx, req, "company.profile_saved", "legal_entity", b.legalEntityId, { fields: Object.keys(b).filter((k) => !["legalEntityId", "version"].includes(k) && (b as Row)[k]) });
      return { version, profile: toProfile((await db.query("SELECT * FROM company_profile WHERE legal_entity_id = $1", [b.legalEntityId])).rows[0]) };
    });
  });
  // What a visitor may read: contact lines only (no registration or tax number).
  app.get("/api/v1/public/company", { config: { rateLimit: { max: deps.publicRateLimit * 10, timeWindow: "1 minute" } } }, async () => {
    const r = (await deps.appPool.query("SELECT * FROM gb.company_public()")).rows[0] as Row | undefined;
    return { company: r ? { legalName: r.legal_name, address: r.address, city: r.city, email: r.email, phone: r.phone, whatsapp: r.whatsapp, website: r.website } : null };
  });

  // ── I-Form template versions
  app.addContentTypeParser(DOCX, { parseAs: "buffer", bodyLimit: MAX_TEMPLATE_BYTES }, (_req, body, done) => done(null, body));
  const base = "/api/v1/form-templates/i-form";
  const versions = async (db: any, entityId: string) => (await db.query(
    `SELECT t.id, t.version, t.file_name, t.size_bytes, t.sha256, t.official, t.official_note, t.active, t.uploaded_at, u.display_name AS uploaded_by
       FROM form_templates t JOIN users u ON u.id = t.uploaded_by WHERE t.legal_entity_id = $1 AND t.kind = 'i_form' ORDER BY t.version DESC`, [entityId])).rows
    .map((r: Row) => ({ id: r.id, version: r.version, fileName: r.file_name, sizeBytes: r.size_bytes, sha256: r.sha256, official: r.official,
      officialNote: r.official_note, active: r.active, uploadedAt: r.uploaded_at, uploadedBy: r.uploaded_by }));
  const state = async (db: any, entityId: string) => {
    const items = await versions(db, entityId);
    return { items, usingBuiltIn: !items.some((v: Row) => v.active) };
  };

  app.get(base, async (req) => {
    const ctx = guard(req);
    ownerOnly(ctx);
    const q = parse(entityQuery, req.query);
    return withActor(deps.appPool, ctx.userId, (db) => state(db, q.legalEntityId));
  });
  app.post(base, async (req, reply) => {
    const ctx = guard(req);
    ownerOnly(ctx);
    const q = parse(uploadQuery, req.query);
    if (!Buffer.isBuffer(req.body)) throw new HttpError(415, "iform.template_invalid", "Send the Word (.docx) file itself.");
    const file = req.body;
    await checkTemplate(file);
    const rawName = typeof req.headers["x-file-name"] === "string" ? decodeURIComponent(req.headers["x-file-name"]) : "i-form.docx";
    const fileName = rawName.replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 160) || "i-form.docx";
    const sha = createHash("sha256").update(file).digest("hex");
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.form_template_add($1,'i_form',$2,$3,$4,$5,$6) AS id",
        [q.legalEntityId, fileName, sha, file, q.official === "true", q.note ?? null])).rows[0].id as string;
      await audit(db, ctx, req, "form_template.added", "form_template", id, { kind: "i_form", official: q.official === "true", sha256: sha, bytes: file.length });
      return state(db, q.legalEntityId);
    });
    return reply.code(201).send(out);
  });
  app.post(`${base}/use-builtin`, async (req) => {
    const ctx = guard(req);
    ownerOnly(ctx);
    const b = parse(builtinBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.form_template_use_builtin($1,'i_form')", [b.legalEntityId]);
      await audit(db, ctx, req, "form_template.builtin_selected", "legal_entity", b.legalEntityId, { kind: "i_form" });
      return state(db, b.legalEntityId);
    });
  });
  app.post(`${base}/:id/activate`, async (req) => {
    const ctx = guard(req);
    ownerOnly(ctx);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const e = (await db.query("SELECT legal_entity_id FROM form_templates WHERE id = $1", [id])).rows[0] as Row | undefined;
      if (!e) throw new HttpError(404, "not_found", "Template version not found.");
      await db.query("SELECT gb.form_template_activate($1)", [id]);
      await audit(db, ctx, req, "form_template.activated", "form_template", id, {});
      return state(db, e.legal_entity_id);
    });
  });
}
