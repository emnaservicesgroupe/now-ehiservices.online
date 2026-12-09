import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { sha256Hex } from "./security";
import { escapeLike, idempotent } from "./candidates";
import type { AuthContext } from "./auth";

// Same model as candidates: every query runs as gb_app inside withActor(), so PostgreSQL row-level security
// (migration 0005) decides what each staff member sees and may change. Contacts inherit their employer's scope.

const Status = z.enum(["prospect", "active", "inactive"]);
const opt = (max: number) => z.string().trim().max(max).optional().or(z.literal("")).transform((v) => (v ? v : null));
const nullableOpt = (max: number) => z.string().trim().max(max).nullable().optional().transform((v) => (v === undefined ? undefined : v || null));
const Country = z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "use a 2-letter country code");
const Website = z.string().trim().max(300).regex(/^https?:\/\/\S+$/, "must start with http:// or https://");

const createBody = z.strictObject({
  legalEntityId: z.uuid(),
  name: z.string().trim().min(2).max(200),
  country: Country,
  city: opt(120),
  industry: opt(120),
  website: Website.optional().or(z.literal("")).transform((v) => (v ? v : null)),
  registrationNo: opt(80),
  notes: opt(2000),
  status: Status.default("prospect"),
});
const patchBody = z.strictObject({
  version: z.number().int().positive(),
  name: z.string().trim().min(2).max(200).optional(),
  country: Country.optional(),
  city: nullableOpt(120),
  industry: nullableOpt(120),
  website: Website.nullable().optional().or(z.literal("").transform(() => null)),
  registrationNo: nullableOpt(80),
  notes: nullableOpt(2000),
  status: Status.optional(),
  archived: z.boolean().optional(),
});
const listQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().max(200).optional(),
  status: Status.optional(),
  country: Country.optional(),
  q: z.string().trim().min(1).max(100).optional(),
});
const Phone = z.string().trim().regex(/^\+?[0-9 ()-]{6,24}$/, "invalid phone");
const contactBody = z.strictObject({
  fullName: z.string().trim().min(2).max(120),
  roleTitle: opt(120),
  email: z.string().trim().max(254).pipe(z.email()).optional().or(z.literal("")).transform((v) => (v ? v : null)),
  phone: Phone.optional().or(z.literal("")).transform((v) => (v ? v : null)),
  isPrimary: z.boolean().default(false),
}).refine((c) => c.email || c.phone, { message: "an email or a phone number is required", path: ["email"] });
const contactPatch = z.strictObject({
  version: z.number().int().positive(),
  fullName: z.string().trim().min(2).max(120).optional(),
  roleTitle: nullableOpt(120),
  email: z.string().trim().max(254).pipe(z.email()).nullable().optional().or(z.literal("").transform(() => null)),
  phone: Phone.nullable().optional().or(z.literal("").transform(() => null)),
  isPrimary: z.boolean().optional(),
  archived: z.boolean().optional(),
});
const idParam = z.strictObject({ id: z.uuid() });
const contactParam = z.strictObject({ id: z.uuid(), contactId: z.uuid() });
const cursorShape = z.tuple([z.string().max(64), z.uuid()]);

const COLS = `id, legal_entity_id, name, country, city, industry, website, registration_no, notes, status, department_id,
  creator_user_id, owner_user_id, assignee_user_id, archived_at, created_at, updated_at, version`;
const CCOLS = "id, employer_id, full_name, role_title, email, phone, is_primary, verified_at, archived_at, created_at, updated_at, version";

type Row = Record<string, any>;
export const toEmployer = (r: Row) => ({
  id: r.id, legalEntityId: r.legal_entity_id, name: r.name, country: r.country, city: r.city, industry: r.industry,
  website: r.website, registrationNo: r.registration_no, notes: r.notes, status: r.status, departmentId: r.department_id,
  creatorUserId: r.creator_user_id, ownerUserId: r.owner_user_id, assigneeUserId: r.assignee_user_id,
  archivedAt: r.archived_at, createdAt: r.created_at, updatedAt: r.updated_at, version: r.version,
  ...(r.contact_count !== undefined ? { contactCount: Number(r.contact_count) } : {}),
});
export const toContact = (r: Row) => ({
  id: r.id, employerId: r.employer_id, fullName: r.full_name, roleTitle: r.role_title, email: r.email, phone: r.phone,
  isPrimary: r.is_primary, verified: r.verified_at !== null, archivedAt: r.archived_at, createdAt: r.created_at,
  updatedAt: r.updated_at, version: r.version,
});

export const audit = (db: PoolClient, actor: string, action: string, type: string, subjectId: string, detail: Record<string, unknown>, requestId: string) =>
  db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,$2,$3,$4,$5,$6)",
    [actor, action, type, subjectId, JSON.stringify(detail), requestId]);

export const requireIdemKey = (h: unknown): string => {
  if (typeof h !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(h)) {
    throw new HttpError(422, "idempotency.key_required", "An Idempotency-Key header (8-128 URL-safe characters) is required.");
  }
  return h;
};

/** Builds "col = $n" pairs for the fields present in a PATCH body. */
export function setClause(changes: Record<string, unknown>, map: Record<string, string>, params: unknown[]) {
  const sets: string[] = [];
  for (const [k, v] of Object.entries(changes)) {
    if (v === undefined || !(k in map)) continue;
    params.push(v);
    sets.push(`${map[k]} = $${params.length}`);
  }
  return sets;
}

export function registerEmployerRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  const base = "/api/v1/employers";

  // ---- employers -------------------------------------------------------------------------------------------------
  app.post(base, async (req, reply) => {
    const ctx = guard(req);
    const body = parse(createBody, req.body);
    const key = requireIdemKey(req.headers["idempotency-key"]);
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, "POST /employers", key, sha256Hex(JSON.stringify(body)), async () => {
        const r = await db.query(
          `INSERT INTO employers (legal_entity_id, name, country, city, industry, website, registration_no, notes, status, creator_user_id, owner_user_id, assignee_user_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$10) RETURNING ${COLS}`,
          [body.legalEntityId, body.name, body.country, body.city, body.industry, body.website, body.registrationNo, body.notes, body.status, ctx.userId],
        );
        await audit(db, ctx.userId, "employer.created", "employer", r.rows[0].id, { name: body.name, country: body.country }, req.id);
        return { status: 201, body: toEmployer(r.rows[0]) };
      }),
    );
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });

  app.get(base, async (req) => {
    const ctx = guard(req);
    const q = parse(listQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const where = ["e.archived_at IS NULL"];
      const params: unknown[] = [];
      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
      if (q.status) where.push(`e.status = ${p(q.status)}`);
      if (q.country) where.push(`e.country = ${p(q.country)}`);
      if (q.q) { const n = p(`%${escapeLike(q.q)}%`); where.push(`(e.name ILIKE ${n} ESCAPE '\\' OR e.city ILIKE ${n} ESCAPE '\\' OR e.industry ILIKE ${n} ESCAPE '\\')`); }
      const total = Number((await db.query(`SELECT count(*) AS n FROM employers e WHERE ${where.join(" AND ")}`, params)).rows[0].n);
      if (q.cursor) {
        let c: z.infer<typeof cursorShape>;
        try { c = cursorShape.parse(JSON.parse(Buffer.from(q.cursor, "base64url").toString("utf8"))); }
        catch { throw new HttpError(422, "validation.failed", "The cursor is invalid."); }
        where.push(`(e.created_at, e.id) < (${p(c[0])}::timestamptz, ${p(c[1])}::uuid)`);
      }
      const rows = (await db.query(
        `SELECT ${COLS.split(",").map((c) => `e.${c.trim()}`).join(", ")}, e.created_at::text AS cursor_ts,
                (SELECT count(*) FROM employer_contacts c WHERE c.employer_id = e.id AND c.archived_at IS NULL) AS contact_count
           FROM employers e WHERE ${where.join(" AND ")} ORDER BY e.created_at DESC, e.id DESC LIMIT ${p(q.limit + 1)}`,
        params,
      )).rows;
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map(toEmployer),
        total,
        nextCursor: rows.length > q.limit && last ? Buffer.from(JSON.stringify([last.cursor_ts, last.id])).toString("base64url") : null,
      };
    });
  });

  app.get(`${base}/:id`, async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const e = (await db.query(`SELECT ${COLS} FROM employers WHERE id=$1`, [id])).rows[0];
      if (!e) throw notFound("Employer"); // 404, never 403: a hidden record's existence is not revealed
      const contacts = (await db.query(
        `SELECT ${CCOLS} FROM employer_contacts WHERE employer_id=$1 AND archived_at IS NULL ORDER BY is_primary DESC, created_at, id`, [id])).rows;
      return { ...toEmployer(e), contacts: contacts.map(toContact) };
    });
  });

  app.patch(`${base}/:id`, async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const { version, archived, ...changes } = parse(patchBody, req.body);
    const params: unknown[] = [id, version];
    const sets = setClause(changes, {
      name: "name", country: "country", city: "city", industry: "industry", website: "website",
      registrationNo: "registration_no", notes: "notes", status: "status",
    }, params);
    if (archived !== undefined) sets.push(archived ? "archived_at = now()" : "archived_at = NULL");
    if (sets.length === 0) throw new HttpError(422, "validation.failed", "Nothing to update.");
    return withActor(deps.appPool, ctx.userId, async (db) => {
      // An archived employer can be restored (archived: false) but not otherwise edited.
      const r = await db.query(
        `UPDATE employers SET ${sets.join(", ")} WHERE id=$1 AND version=$2 ${archived === false ? "" : "AND archived_at IS NULL"} RETURNING ${COLS}`, params);
      if (r.rows[0]) {
        const fields = [...Object.keys(changes).filter((k) => (changes as Record<string, unknown>)[k] !== undefined), ...(archived !== undefined ? ["archived"] : [])];
        await audit(db, ctx.userId, archived ? "employer.archived" : archived === false ? "employer.restored" : "employer.updated", "employer", id, { fields }, req.id);
        return toEmployer(r.rows[0]);
      }
      const cur = (await db.query("SELECT version FROM employers WHERE id=$1", [id])).rows[0];
      if (!cur) throw notFound("Employer");
      if (cur.version !== version) {
        throw new HttpError(409, "conflict.version", "This record was changed by someone else. Reload and try again.", { currentVersion: cur.version });
      }
      throw new HttpError(403, "auth.forbidden", "You do not have permission to change this employer.");
    });
  });

  // ---- contacts --------------------------------------------------------------------------------------------------
  app.post(`${base}/:id/contacts`, async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const body = parse(contactBody, req.body);
    const key = requireIdemKey(req.headers["idempotency-key"]);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const e = (await db.query("SELECT id FROM employers WHERE id=$1 AND archived_at IS NULL", [id])).rows[0];
      if (!e) throw notFound("Employer");
      return idempotent(db, ctx.userId, `POST /employers/${id}/contacts`, key, sha256Hex(JSON.stringify(body)), async () => {
        if (body.isPrimary) await db.query("UPDATE employer_contacts SET is_primary=false WHERE employer_id=$1 AND is_primary AND archived_at IS NULL", [id]);
        const r = await db.query(
          `INSERT INTO employer_contacts (employer_id, full_name, role_title, email, phone, is_primary, creator_user_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${CCOLS}`,
          [id, body.fullName, body.roleTitle, body.email, body.phone, body.isPrimary, ctx.userId],
        );
        await audit(db, ctx.userId, "employer.contact_added", "employer", id, { contactId: r.rows[0].id }, req.id);
        return { status: 201, body: toContact(r.rows[0]) };
      });
    });
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });

  app.patch(`${base}/:id/contacts/:contactId`, async (req) => {
    const ctx = guard(req);
    const { id, contactId } = parse(contactParam, req.params);
    const { version, archived, ...changes } = parse(contactPatch, req.body);
    const params: unknown[] = [contactId, id, version];
    const sets = setClause(changes, { fullName: "full_name", roleTitle: "role_title", email: "email", phone: "phone", isPrimary: "is_primary" }, params);
    if (archived) sets.push("archived_at = now()", "is_primary = false");
    if (sets.length === 0) throw new HttpError(422, "validation.failed", "Nothing to update.");
    return withActor(deps.appPool, ctx.userId, async (db) => {
      if (changes.isPrimary && !archived) {
        await db.query("UPDATE employer_contacts SET is_primary=false WHERE employer_id=$1 AND id<>$2 AND is_primary AND archived_at IS NULL", [id, contactId]);
      }
      const r = await db.query(
        `UPDATE employer_contacts SET ${sets.join(", ")} WHERE id=$1 AND employer_id=$2 AND version=$3 AND archived_at IS NULL RETURNING ${CCOLS}`, params);
      const row = r.rows[0];
      if (row) {
        await audit(db, ctx.userId, archived ? "employer.contact_removed" : "employer.contact_updated", "employer", id, { contactId, fields: Object.keys(changes) }, req.id);
        return toContact(row);
      }
      const cur = (await db.query("SELECT version, archived_at FROM employer_contacts WHERE id=$1 AND employer_id=$2", [contactId, id])).rows[0];
      if (!cur || cur.archived_at) throw notFound("Contact");
      if (cur.version !== version) {
        throw new HttpError(409, "conflict.version", "This record was changed by someone else. Reload and try again.", { currentVersion: cur.version });
      }
      throw new HttpError(403, "auth.forbidden", "You do not have permission to change this contact.");
    });
  });
}
