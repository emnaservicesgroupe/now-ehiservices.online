import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { ageOn, todayIn } from "./age";
import { buildIForm } from "./i-form";
import { readImageInfo } from "./image-info";
import { makeThumbnail } from "./photo-thumb";
import type { AuthContext } from "./auth";

// Candidate photo + the Albania I-Form. Everything runs as gb_app inside withActor(): the database decides which
// candidate and which photo the signed-in user may touch; this file adds validation and friendly errors only.

export const MAX_PHOTO_BYTES = 3 * 1024 * 1024;
const MIN_PHOTO_PX = 100;
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const BUSINESS_TZ = "Europe/Tirane";
const idParam = z.strictObject({ id: z.uuid() });

// Shipped next to the code (apps/api/src/assets in dev and tests, dist/api/assets in the production bundle).
const TEMPLATE_URL = new URL("./assets/i-form-template.docx", import.meta.url);
let template: Buffer | null = null;
const loadTemplate = async () => (template ??= await readFile(TEMPLATE_URL));

type Row = Record<string, any>;
const audit = (db: PoolClient, actor: string, action: string, subjectId: string, detail: Record<string, unknown>, requestId: string) =>
  db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,$2,'candidate',$3,$4,$5)",
    [actor, action, subjectId, JSON.stringify(detail), requestId]);

/** What the I-Form still lacks for this candidate. Empty boxes are left empty on the form; nothing is guessed. */
export function missingForIForm(c: { dateOfBirth: string | null; fatherName: string | null; motherName: string | null; hasPhoto: boolean }): string[] {
  const m: string[] = [];
  if (!c.dateOfBirth) m.push("dateOfBirth");
  if (!c.fatherName) m.push("fatherName");
  if (!c.motherName) m.push("motherName");
  if (!c.hasPhoto) m.push("photo");
  return m;
}

const cleanText = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
const personLine = (m: Row) => [cleanText(m.given_names), cleanText(m.family_name)].filter(Boolean).join(" ") + (m.dob ? ` (born ${m.dob})` : "");

/** What the CRM holds beyond the template's own rows. A value is null when nothing is recorded, so the form says "Missing / Required" instead of leaving a blank. */
async function supplementaryRows(db: PoolClient, id: string) {
  const c = (await db.query(
    `SELECT date_of_birth::text AS dob, nationality, profession, passport_expiry::text AS passport_expiry,
            father_given_names, father_family_name, mother_given_names, mother_family_name FROM candidates WHERE id = $1`, [id])).rows[0] as Row;
  const family = (await db.query(
    "SELECT relation, given_names, family_name, dob::text AS dob FROM family_members WHERE candidate_id = $1 AND archived_at IS NULL ORDER BY relation, dob NULLS LAST, created_at", [id])).rows as Row[];
  const parent = (given: unknown, fam: unknown) => {
    const g = cleanText(given), f = cleanText(fam);
    return g || f ? `Given names: ${g || "-"}\nFamily name: ${f || "-"}` : null;
  };
  const spouses = family.filter((m) => m.relation === "spouse").map(personLine);
  const children = family.filter((m) => m.relation === "child").map(personLine);
  return [
    { label: "Date of birth", value: c.dob ?? null },
    { label: "Nationality", value: c.nationality ?? null },
    { label: "Profession", value: cleanText(c.profession) || null },
    { label: "Passport expiry date", value: c.passport_expiry ?? null },
    { label: "Father", value: parent(c.father_given_names, c.father_family_name) },
    { label: "Mother", value: parent(c.mother_given_names, c.mother_family_name) },
    { label: "Spouse", value: spouses.length ? spouses.join("\n") : null },
    { label: "Children", value: children.length ? children.join("\n") : "None recorded. Confirm with the applicant.", ...(children.length ? {} : { note: "An empty list is not proof that there are no children." }) },
    { label: "Previous Albanian visas and residence permits", value: null, note: "The CRM does not record these yet." },
    { label: "Previous addresses and residences", value: null, note: "The CRM does not record these yet." },
  ];
}

async function loadForForm(db: PoolClient, id: string) {
  const r = (await db.query(
    `SELECT c.id, c.file_no, c.given_names, c.family_name, c.date_of_birth::text AS dob, c.father_given_names, c.mother_given_names, c.destination_country,
            gb.has_scope('candidate:export', c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate') AS can_export,
            EXISTS (SELECT 1 FROM candidate_photos p WHERE p.candidate_id = c.id) AS has_photo
       FROM candidates c WHERE c.id = $1 AND c.archived_at IS NULL`, [id])).rows[0] as Row | undefined;
  if (!r) throw notFound("Candidate"); // 404 for hidden records too: existence is not revealed
  const missing = missingForIForm({ dateOfBirth: r.dob, fatherName: r.father_given_names, motherName: r.mother_given_names, hasPhoto: r.has_photo });
  return { r, missing, applicable: r.destination_country === "AL", canExport: r.can_export === true };
}

export function registerCandidateFormRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  const base = "/api/v1/candidates";

  // Raw image bytes (not JSON, not base64): the browser uploads the file as-is. Limit enforced by the parser itself.
  app.addContentTypeParser(["image/jpeg", "image/png"], { parseAs: "buffer", bodyLimit: MAX_PHOTO_BYTES }, (_req, body, done) => done(null, body));

  app.post(`${base}/:id/photo`, async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const bytes = req.body;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new HttpError(415, "photo.unsupported_type", "Upload a JPEG or PNG image.");
    const info = readImageInfo(bytes); // decided from the bytes, never from the file name
    if (!info) throw new HttpError(422, "photo.invalid", "This file is not a valid JPEG or PNG image.");
    if (String(req.headers["content-type"] ?? "").split(";")[0]?.trim() !== info.contentType) {
      throw new HttpError(422, "photo.type_mismatch", "The file content does not match its declared type.");
    }
    if (info.width < MIN_PHOTO_PX || info.height < MIN_PHOTO_PX) throw new HttpError(422, "photo.too_small", `The photo must be at least ${MIN_PHOTO_PX}×${MIN_PHOTO_PX} pixels.`, { min: MIN_PHOTO_PX });
    const sha = createHash("sha256").update(bytes).digest("hex");
    // A header that parses is not proof the picture decodes: make the thumbnail BEFORE touching the database.
    const thumb = await makeThumbnail(bytes);
    if (!thumb) throw new HttpError(422, "photo.invalid", "This file is not a valid JPEG or PNG image.");

    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      if (!(await db.query("SELECT 1 FROM candidates WHERE id=$1 AND archived_at IS NULL", [id])).rowCount) throw notFound("Candidate");
      const latest = (await db.query("SELECT id, sha256, uploaded_at FROM candidate_photos WHERE candidate_id=$1 ORDER BY uploaded_at DESC, id DESC LIMIT 1", [id])).rows[0] as Row | undefined;
      // Uploading the very same picture again (double click, retry) changes nothing.
      if (latest && latest.sha256 === sha) return { status: 200, id: latest.id as string, uploadedAt: latest.uploaded_at as string, replayed: true };
      const ins = await db.query(
        `INSERT INTO candidate_photos (candidate_id, content_type, width, height, byte_size, sha256, data, thumb, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, uploaded_at`,
        [id, info.contentType, info.width, info.height, bytes.length, sha, bytes, thumb, ctx.userId]);
      await audit(db, ctx.userId, "candidate.photo_added", id, { photoId: ins.rows[0].id, bytes: bytes.length, contentType: info.contentType }, req.id);
      return { status: 201, id: ins.rows[0].id as string, uploadedAt: ins.rows[0].uploaded_at as string, replayed: false };
    });
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send({ id: out.id, contentType: info.contentType, width: info.width, height: info.height, byteSize: bytes.length, uploadedAt: out.uploadedAt });
  });

  app.get(`${base}/:id/photo`, async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const r = (await withActor(deps.appPool, ctx.userId, (db) =>
      db.query("SELECT content_type, data FROM candidate_photos WHERE candidate_id=$1 ORDER BY uploaded_at DESC, id DESC LIMIT 1", [id]))).rows[0] as Row | undefined;
    if (!r) throw notFound("Photo"); // no photo, or a candidate this user cannot see: indistinguishable on purpose
    return reply.header("content-type", r.content_type).send(r.data);
  });

  /** Small list/card picture (≈10 KB). Same visibility rule as the full photo: whoever can see the candidate. */
  app.get(`${base}/:id/photo/thumb`, async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const r = (await withActor(deps.appPool, ctx.userId, (db) =>
      db.query("SELECT thumb FROM candidate_photos WHERE candidate_id=$1 ORDER BY uploaded_at DESC, id DESC LIMIT 1", [id]))).rows[0] as Row | undefined;
    if (!r?.thumb) throw notFound("Photo");
    return reply.header("content-type", "image/jpeg").send(r.thumb);
  });

  app.get(`${base}/:id/i-form/status`, async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const { r, missing, applicable, canExport } = await withActor(deps.appPool, ctx.userId, (db) => loadForForm(db, id));
    return { applicable, destinationCountry: r.destination_country ?? null, canDownload: applicable && canExport, missing };
  });

  app.get(`${base}/:id/i-form`, async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const built = await withActor(deps.appPool, ctx.userId, async (db) => {
      const { r, missing, applicable, canExport } = await loadForForm(db, id);
      if (!canExport) throw new HttpError(403, "auth.forbidden", "You do not have permission to download this form.");
      if (!applicable) throw new HttpError(422, "iform.not_applicable", "The I-Form applies only to candidates whose destination is Albania.");
      const photoRow = (await db.query("SELECT content_type, width, height, data FROM candidate_photos WHERE candidate_id=$1 ORDER BY uploaded_at DESC, id DESC LIMIT 1", [id])).rows[0] as Row | undefined;
      // The owner's own template version when one is in use (migration 0047), else the built-in draft template.
      const active = (await db.query(
        `SELECT version, official, content FROM form_templates
          WHERE kind = 'i_form' AND active AND legal_entity_id = (SELECT legal_entity_id FROM candidates WHERE id = $1)`, [id])).rows[0] as Row | undefined;
      const doc = await buildIForm(active ? (active.content as Buffer) : await loadTemplate(), {
        givenNames: r.given_names, familyName: r.family_name,
        fatherName: r.father_given_names ?? null, motherName: r.mother_given_names ?? null,
        age: r.dob ? ageOn(r.dob, todayIn(BUSINESS_TZ)) : null,
        photo: photoRow ? { contentType: photoRow.content_type, width: photoRow.width, height: photoRow.height, bytes: photoRow.data } : null,
        extra: await supplementaryRows(db, id),
      }, { official: active?.official === true });
      // Personal data leaves the system here: who, when, and what was still missing is on the permanent record.
      await audit(db, ctx.userId, "candidate.iform_downloaded", id, { missing, template: active ? { version: active.version, official: active.official } : "built-in" }, req.id);
      return { doc, fileNo: r.file_no as string };
    });
    const safe = built.fileNo.replace(/[^A-Za-z0-9._-]/g, "_");
    return reply.header("content-type", DOCX).header("content-disposition", `attachment; filename="I-Form_${safe}.docx"`).send(built.doc);
  });
}
