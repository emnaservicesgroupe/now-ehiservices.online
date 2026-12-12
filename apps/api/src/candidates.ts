import { z } from "zod";
import { parseFlexibleDate } from "@globe-bridge/normalize";
import { APPLICATION_STATUSES } from "@globe-bridge/workflows";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { sha256Hex } from "./security";
import { idempotent } from "./idempotency";
import type { AuthContext } from "./auth";

// Row-level visibility is enforced by PostgreSQL itself (docs/04 §5): every query here runs as `gb_app`
// inside withActor(), so a bug in this file cannot widen what a staff member sees.

const Sex = z.enum(["male", "female", "unknown"]);
const Name = z.string().trim().min(1).max(120);

const PersonName = z.string().trim().min(1).max(120);
/** A real calendar date, not in the future and not absurdly old. Compared as plain strings/dates: no time-zone arithmetic. */
const flexDate = (v: unknown) => (typeof v === "string" ? parseFlexibleDate(v) ?? v : v);
const DateOfBirth = z.preprocess(flexDate, z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => {
  const d = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) return false;
  return v >= "1900-01-01" && v <= new Date().toISOString().slice(0, 10);
}, "must be a real date between 1900-01-01 and today"));
const Country2 = z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "two-letter country code");
/** The expiry printed on the passport: a real date, 1950 .. 2100. It may already be in the past (that is what the "expired" filter finds). */
const PassportExpiry = z.preprocess(flexDate, z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => {
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v && v >= "1950-01-01" && v <= "2100-12-31";
}, "must be a real date between 1950-01-01 and 2100-12-31"));
const Profession = z.string().trim().min(1).max(120);
const details = {
  dateOfBirth: DateOfBirth, fatherGivenNames: PersonName, fatherFamilyName: PersonName,
  motherGivenNames: PersonName, motherFamilyName: PersonName, destinationCountry: Country2,
  profession: Profession, nationality: Country2, passportExpiry: PassportExpiry,
} as const;
const createBody = z.strictObject({
  legalEntityId: z.uuid(),
  givenNames: Name,
  familyName: Name,
  sex: Sex.default("unknown"),
  departmentId: z.uuid().nullish(),
  dateOfBirth: details.dateOfBirth.nullish(), fatherGivenNames: details.fatherGivenNames.nullish(), fatherFamilyName: details.fatherFamilyName.nullish(),
  motherGivenNames: details.motherGivenNames.nullish(), motherFamilyName: details.motherFamilyName.nullish(), destinationCountry: details.destinationCountry.nullish(),
  profession: details.profession.nullish(), nationality: details.nationality.nullish(), passportExpiry: details.passportExpiry.nullish(),
});
const patchBody = z.strictObject({
  version: z.number().int().positive(),
  givenNames: Name.optional(),
  familyName: Name.optional(),
  sex: Sex.optional(),
  dateOfBirth: details.dateOfBirth.nullable().optional(), fatherGivenNames: details.fatherGivenNames.nullable().optional(), fatherFamilyName: details.fatherFamilyName.nullable().optional(),
  motherGivenNames: details.motherGivenNames.nullable().optional(), motherFamilyName: details.motherFamilyName.nullable().optional(), destinationCountry: details.destinationCountry.nullable().optional(),
  profession: details.profession.nullable().optional(), nationality: details.nationality.nullable().optional(), passportExpiry: details.passportExpiry.nullable().optional(),
});
const listQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().max(200).optional(),
  sex: Sex.optional(),
  q: z.string().trim().min(1).max(100).optional(),
  /** Filter by the status of ANY of the candidate's employer applications, or "none" = never submitted to an employer. */
  applicationStatus: z.enum([...APPLICATION_STATUSES, "none", "any"]).optional(),
  nationality: Country2.optional(),
  destinationCountry: Country2.optional(),
  /** Words in the profession (contains, case-insensitive). */
  profession: z.string().trim().min(1).max(120).optional(),
  /** expired = the printed date has passed; soon = it passes within 7 months (the first alert threshold); missing = no date recorded. */
  passport: z.enum(["expired", "soon", "missing"]).optional(),
  /** Added in the last N days (the dashboard's "New candidates"). */
  createdWithinDays: z.coerce.number().int().min(1).max(365).optional(),
});
const idParam = z.strictObject({ id: z.uuid() });
const cursorShape = z.tuple([z.string().max(64), z.uuid()]);

const COLS = `id, file_no, legal_entity_id, given_names, family_name, sex, department_id, creator_user_id, owner_user_id, assignee_user_id, archived_at, merged_into, created_at, updated_at, version,
  date_of_birth::text AS date_of_birth, father_given_names, father_family_name, mother_given_names, mother_family_name, destination_country,
  profession, nationality, passport_expiry::text AS passport_expiry`;

/** The one application that represents a candidate in tables: the primary one if chosen, else the most recently changed.
 *  Evaluated under the caller's row-level security, so a user who may not see applications simply gets null. */
const HEADLINE_APPLICATION = `(SELECT jsonb_build_object('status', a.status, 'employerName', e.name, 'isPrimary', a.is_primary,
    'count', (SELECT count(*)::int FROM employer_applications x WHERE x.candidate_id = candidates.id))
  FROM employer_applications a LEFT JOIN employers e ON e.id = a.employer_id
  WHERE a.candidate_id = candidates.id ORDER BY a.is_primary DESC, a.status_changed_at DESC, a.id LIMIT 1)`;

type Row = Record<string, any>;
export const toCandidate = (r: Row) => ({
  id: r.id, fileNo: r.file_no, legalEntityId: r.legal_entity_id, givenNames: r.given_names, familyName: r.family_name,
  sex: r.sex, departmentId: r.department_id, creatorUserId: r.creator_user_id, ownerUserId: r.owner_user_id,
  assigneeUserId: r.assignee_user_id, archivedAt: r.archived_at, mergedInto: r.merged_into ?? null, createdAt: r.created_at, updatedAt: r.updated_at, version: r.version,
  dateOfBirth: r.date_of_birth ?? null, fatherGivenNames: r.father_given_names ?? null, fatherFamilyName: r.father_family_name ?? null,
  motherGivenNames: r.mother_given_names ?? null, motherFamilyName: r.mother_family_name ?? null, destinationCountry: r.destination_country ?? null,
  profession: r.profession ?? null, nationality: r.nationality ?? null, passportExpiry: r.passport_expiry ?? null,
});

const audit = (db: PoolClient, actor: string, action: string, subjectId: string, detail: Record<string, unknown>, requestId: string) =>
  db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,$2,'candidate',$3,$4,$5)",
    [actor, action, subjectId, JSON.stringify(detail), requestId]);

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => "\\" + c);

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
          `INSERT INTO candidates (legal_entity_id, file_no, given_names, family_name, sex, department_id, creator_user_id, owner_user_id, assignee_user_id,
             date_of_birth, father_given_names, father_family_name, mother_given_names, mother_family_name, destination_country,
             profession, nationality, passport_expiry)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING ${COLS}`,
          [body.legalEntityId, fileNo, body.givenNames, body.familyName, body.sex, body.departmentId ?? null, ctx.userId,
            body.dateOfBirth ?? null, body.fatherGivenNames ?? null, body.fatherFamilyName ?? null, body.motherGivenNames ?? null, body.motherFamilyName ?? null, body.destinationCountry ?? null,
            body.profession ?? null, body.nationality ?? null, body.passportExpiry ?? null],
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
      if (q.applicationStatus === "any") where.push("EXISTS (SELECT 1 FROM employer_applications fa WHERE fa.candidate_id = candidates.id)");
      else if (q.applicationStatus === "none") where.push("NOT EXISTS (SELECT 1 FROM employer_applications fa WHERE fa.candidate_id = candidates.id)");
      else if (q.applicationStatus) where.push(`EXISTS (SELECT 1 FROM employer_applications fa WHERE fa.candidate_id = candidates.id AND fa.status = ${p(q.applicationStatus)})`);
      if (q.createdWithinDays) where.push(`created_at >= now() - make_interval(days => ${p(q.createdWithinDays)})`);
      if (q.nationality) where.push(`nationality = ${p(q.nationality)}`);
      if (q.destinationCountry) where.push(`destination_country = ${p(q.destinationCountry)}`);
      if (q.profession) where.push(`profession ILIKE ${p(`%${escapeLike(q.profession)}%`)} ESCAPE '\\'`);
      // "Today" is the operating day in Tirana (docs/01), not the database server's UTC day.
      const tirana = "(now() AT TIME ZONE 'Europe/Tirane')::date";
      if (q.passport === "expired") where.push(`passport_expiry < ${tirana}`);
      else if (q.passport === "soon") where.push(`passport_expiry >= ${tirana} AND passport_expiry <= ${tirana} + interval '7 months'`);
      else if (q.passport === "missing") where.push("passport_expiry IS NULL");
      if (q.q) { const n = p(`%${escapeLike(q.q)}%`); where.push(`(given_names ILIKE ${n} ESCAPE '\\' OR family_name ILIKE ${n} ESCAPE '\\' OR file_no ILIKE ${n} ESCAPE '\\')`); }
      // Exact counts of what THIS actor may see under the same filters (BR: counters respect scope), per sex BEFORE the sex
      // filter is applied, so All / Male / Female / Unknown show what each choice would return (blueprint T26). Each
      // person is one row: no join can count someone twice.
      const bySex = (await db.query(`SELECT sex, count(*)::int AS n FROM candidates WHERE ${where.join(" AND ")} GROUP BY sex`, params)).rows;
      const sexCounts = { male: 0, female: 0, unknown: 0, all: 0 };
      for (const r of bySex) { sexCounts[r.sex as "male" | "female" | "unknown"] = r.n; sexCounts.all += r.n; }
      const total = q.sex ? sexCounts[q.sex] : sexCounts.all;
      if (q.sex) where.push(`sex = ${p(q.sex)}`);
      if (q.cursor) {
        let c: z.infer<typeof cursorShape>;
        try { c = cursorShape.parse(JSON.parse(Buffer.from(q.cursor, "base64url").toString("utf8"))); }
        catch { throw new HttpError(422, "validation.failed", "The cursor is invalid."); }
        where.push(`(created_at, id) < (${p(c[0])}::timestamptz, ${p(c[1])}::uuid)`);
      }
      const rows = (await db.query(
        `SELECT ${COLS}, created_at::text AS cursor_ts, ${HEADLINE_APPLICATION} AS headline,
          (SELECT p.id FROM candidate_photos p WHERE p.candidate_id = candidates.id ORDER BY p.uploaded_at DESC, p.id DESC LIMIT 1) AS photo_id FROM candidates WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ${p(q.limit + 1)}`,
        params,
      )).rows;
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({ ...toCandidate(r), employerApplication: r.headline ?? null, photoId: r.photo_id ?? null })),
        total,
        sexCounts,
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
    const map: Record<string, string> = {
      givenNames: "given_names", familyName: "family_name", sex: "sex",
      dateOfBirth: "date_of_birth", fatherGivenNames: "father_given_names", fatherFamilyName: "father_family_name",
      motherGivenNames: "mother_given_names", motherFamilyName: "mother_family_name", destinationCountry: "destination_country",
      profession: "profession", nationality: "nationality", passportExpiry: "passport_expiry",
    };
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
