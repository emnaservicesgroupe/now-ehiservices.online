import { z } from "zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { decrypt, derivePiiKeys, encrypt, identifierHash, normalizePassportNumber, sha256Hex } from "./security";
import { idempotent } from "./idempotency";
import type { AuthContext } from "./auth";

// A candidate's contacts, passports and family (migration 0010). Every query runs as gb_app inside withActor(), so
// PostgreSQL decides visibility: these rows follow their candidate. Passport numbers are encrypted here, with a key
// that never reaches the database, and only a keyed hash is used to spot duplicates.

const day = z.iso.date();
const country = z.string().trim().regex(/^[A-Za-z]{2}$/, "ISO 3166-1 alpha-2").transform((s) => s.toUpperCase());
const optText = (max: number) => z.string().trim().max(max).nullable().optional().transform((v) => (v ? v : v === undefined ? undefined : null));
const version = z.number().int().positive();

const contactCreate = z.strictObject({
  kind: z.enum(["phone", "whatsapp", "email"]),
  value: z.string().trim().min(3).max(254),
  scope: z.enum(["personal", "agency_official"]).default("personal"),
  isPrimary: z.boolean().default(false),
});
const contactPatch = z.strictObject({
  version,
  value: z.string().trim().min(3).max(254).optional(),
  scope: z.enum(["personal", "agency_official"]).optional(),
  isPrimary: z.boolean().optional(),
  archived: z.boolean().optional(),
});

const passportFields = {
  number: z.string().trim().min(5).max(40),
  issuingCountry: country,
  authority: optText(120),
  issueDate: day.nullable().optional(),
  expiryDate: day,
  // false = the expiry is only the "issue date + 5 years" suggestion and nobody has checked it against the passport yet.
  expiryConfirmed: z.boolean().default(true),
};
const passportCreate = z.strictObject({ ...passportFields, isCurrent: z.boolean().default(true) });
const passportPatch = z.strictObject({
  version,
  number: passportFields.number.optional(),
  issuingCountry: country.optional(),
  authority: optText(120),
  issueDate: day.nullable().optional(),
  expiryDate: day.optional(),
  expiryConfirmed: z.boolean().optional(),
  isCurrent: z.boolean().optional(),
  verificationStatus: z.enum(["unverified", "verified", "rejected"]).optional(),
  archived: z.boolean().optional(),
});

// Father and mother are fields on the candidate itself (I-Form); this list holds the rest of the family.
const Relation = z.enum(["spouse", "child", "sibling", "other"]);
const Gender = z.enum(["male", "female", "unknown"]);
const familyCreate = z.strictObject({
  relation: Relation,
  givenNames: z.string().trim().min(1).max(120),
  familyName: optText(120),
  dob: day.nullable().optional(),
  birthPlace: optText(120),
  gender: Gender.default("unknown"),
  inCare: z.boolean().default(false),
  asPrinted: z.boolean().default(false),
});
const familyPatch = z.strictObject({
  version,
  relation: Relation.optional(),
  givenNames: z.string().trim().min(1).max(120).optional(),
  familyName: optText(120),
  dob: day.nullable().optional(),
  birthPlace: optText(120),
  gender: Gender.optional(),
  inCare: z.boolean().optional(),
  asPrinted: z.boolean().optional(),
  archived: z.boolean().optional(),
});

const candParam = z.strictObject({ id: z.uuid() });
const childParam = z.strictObject({ id: z.uuid(), childId: z.uuid() });

type Row = Record<string, any>;

const audit = (db: PoolClient, actor: string, action: string, type: string, subject: string, detail: Record<string, unknown>, requestId: string) =>
  db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,$2,$3,$4,$5,$6)",
    [actor, action, type, subject, JSON.stringify(detail), requestId]);

function requireIdemKey(key: unknown): string {
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
    throw new HttpError(422, "idempotency.key_required", "An Idempotency-Key header (8-128 URL-safe characters) is required.");
  }
  return key;
}

/** "col = $n" for every field that was sent (undefined = not sent; null = clear). Pushes the values onto params. */
function setClause(fields: Record<string, unknown>, columns: Record<string, string>, params: unknown[]): string[] {
  const sets: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || !(k in columns)) continue;
    params.push(v);
    sets.push(`${columns[k]} = $${params.length}`);
  }
  return sets;
}

const CONTACT_COLS = `id, candidate_id, kind, value_raw, value_norm, scope, is_primary, verified_at, archived_at, created_at, version,
  gb.contact_matches(kind, value_norm, candidate_id) AS matches,
  gb.contact_match_elsewhere(kind, value_norm, candidate_id) AS elsewhere`;
const toContact = (r: Row) => ({
  id: r.id, candidateId: r.candidate_id, kind: r.kind, value: r.value_raw, valueNormalized: r.value_norm, scope: r.scope,
  isPrimary: r.is_primary, verifiedAt: r.verified_at, archivedAt: r.archived_at, createdAt: r.created_at, version: r.version,
  // Same number or e-mail on other candidates: a signal for staff to check, never a block.
  otherCandidatesWithSameValue: r.matches,
  // On a candidate the caller cannot see: a yes/no only, shown as the fixed BR-02 message.
  possibleDuplicateElsewhere: r.elsewhere,
});

const PASSPORT_COLS = `id, candidate_id, number_last4, issuing_country, authority, issue_date::text AS issue_date,
  expiry_date::text AS expiry_date, expiry_confirmed, (expiry_date < current_date) AS expired,
  (expiry_date >= current_date AND expiry_date < current_date + 180) AS expires_soon,
  verification_status, verified_by, verified_at, is_current, archived_at, created_at, version`;
const toPassport = (r: Row) => ({
  id: r.id, candidateId: r.candidate_id, numberMasked: `•••• ${r.number_last4}`, issuingCountry: r.issuing_country,
  authority: r.authority, issueDate: r.issue_date, expiryDate: r.expiry_date, expiryConfirmed: r.expiry_confirmed, expired: r.expired, expiresSoon: r.expires_soon,
  verificationStatus: r.verification_status, verifiedBy: r.verified_by, verifiedAt: r.verified_at, isCurrent: r.is_current,
  archivedAt: r.archived_at, createdAt: r.created_at, version: r.version,
});

const FAMILY_COLS = `id, candidate_id, relation, given_names, family_name, dob::text AS dob, birth_place, gender, in_care, as_printed,
  archived_at, created_at, version`;
const toFamily = (r: Row) => ({
  id: r.id, candidateId: r.candidate_id, relation: r.relation, givenNames: r.given_names, familyName: r.family_name, dob: r.dob,
  birthPlace: r.birth_place, gender: r.gender, inCare: r.in_care, asPrinted: r.as_printed, archivedAt: r.archived_at,
  createdAt: r.created_at, version: r.version,
});

const today = () => new Date().toISOString().slice(0, 10);
const notFuture = (d: string | null | undefined, field: string) => {
  if (d && d > today()) throw new HttpError(422, "validation.failed", `${field} cannot be in the future.`, { fields: [field] });
};

/** The candidate must be visible (404 otherwise) — checked before any child row is created. */
const requireCandidate = async (db: PoolClient, id: string) => {
  const r = await db.query("SELECT id FROM candidates WHERE id=$1 AND archived_at IS NULL", [id]);
  if (!r.rows[0]) throw notFound("Candidate");
};

/** After a 0-row UPDATE: hidden (404), stale version (409) or not permitted (403). */
const explain = async (db: PoolClient, table: string, candidateId: string, id: string, ver: number, what: string): Promise<never> => {
  const cur = (await db.query(`SELECT version FROM ${table} WHERE id=$1 AND candidate_id=$2`, [id, candidateId])).rows[0];
  if (!cur) throw notFound(what);
  if (cur.version !== ver) {
    throw new HttpError(409, "conflict.version", "This record was changed by someone else. Reload and try again.", { currentVersion: cur.version });
  }
  throw new HttpError(403, "auth.forbidden", `You do not have permission to change this ${what.toLowerCase()}.`);
};

/** The fixed BR-02 answer for a duplicate on a record the caller may not see: no name, owner, agency or count. */
const possibleDuplicate = () =>
  new HttpError(409, "duplicate.possible", "An existing candidate record may already exist. Please contact administration.");

const uniqueViolation = (err: any): never => {
  // Reached only when the clashing passport is NOT visible to the caller (a visible one is caught before the write).
  if (err?.code === "23505" && err?.constraint === "passports_unique_number") throw possibleDuplicate();
  throw err;
};

/** A current passport with this number on another candidate the caller CAN see: say so plainly. */
const visiblePassportClash = async (db: PoolClient, country: string, hash: string, candidateId: string, exceptId?: string) => {
  const r = await db.query(
    `SELECT 1 FROM passports WHERE issuing_country=$1 AND number_hash=$2 AND is_current AND archived_at IS NULL
       AND candidate_id <> $3 AND ($4::uuid IS NULL OR id <> $4)`, [country, hash, candidateId, exceptId ?? null]);
  if (r.rows[0]) throw new HttpError(409, "conflict.passport_duplicate", "This passport number is already recorded for another candidate.");
};

export function registerCandidateDetailRoutes(
  app: FastifyInstance,
  deps: { appPool: Pool; piiKey: Buffer; revealsPerHour?: number },
  guard: (req: any) => AuthContext,
) {
  const keys = derivePiiKeys(deps.piiKey);
  const base = "/api/v1/candidates/:id";

  /** Everything on the candidate page in one round trip. */
  app.get(`${base}/details`, async (req) => {
    const ctx = guard(req);
    const { id } = parse(candParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const c = await db.query("SELECT id FROM candidates WHERE id=$1", [id]);
      if (!c.rows[0]) throw notFound("Candidate");
      // One connection, one transaction: queries run one after another.
      const contacts = await db.query(`SELECT ${CONTACT_COLS} FROM candidate_contacts WHERE candidate_id=$1 AND archived_at IS NULL ORDER BY kind, is_primary DESC, created_at`, [id]);
      const passports = await db.query(`SELECT ${PASSPORT_COLS} FROM passports WHERE candidate_id=$1 AND archived_at IS NULL ORDER BY is_current DESC, expiry_date DESC`, [id]);
      const family = await db.query(`SELECT ${FAMILY_COLS} FROM family_members WHERE candidate_id=$1 AND archived_at IS NULL
                  ORDER BY array_position(ARRAY['spouse','child','sibling','other'], relation), dob NULLS LAST, created_at`, [id]);
      const perms = await db.query(`SELECT gb.candidate_scope('candidate:update', $1) AS can_edit, gb.candidate_scope('candidate:view_identity', $1) AS can_reveal,
                         gb.candidate_scope('candidate:verify', $1) AS can_verify`, [id]);
      const p = perms.rows[0];
      return {
        contacts: contacts.rows.map(toContact),
        passports: passports.rows.map(toPassport),
        family: family.rows.map(toFamily),
        // What the caller may do on THIS candidate (scope-aware), so the page shows only usable controls.
        can: { edit: p.can_edit, revealPassportNumber: p.can_reveal, verifyPassport: p.can_verify },
      };
    });
  });

  // ---- contacts ----------------------------------------------------------------------------------------------
  app.post(`${base}/contacts`, async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(candParam, req.params);
    const body = parse(contactCreate, req.body);
    const key = requireIdemKey(req.headers["idempotency-key"]);
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, `POST /candidates/${id}/contacts`, key, sha256Hex(JSON.stringify(body)), async () => {
        await requireCandidate(db, id);
        if (body.isPrimary) {
          await db.query("UPDATE candidate_contacts SET is_primary=false WHERE candidate_id=$1 AND kind=$2 AND is_primary AND archived_at IS NULL", [id, body.kind]);
        }
        const ins = await db.query(
          `INSERT INTO candidate_contacts (candidate_id, kind, value_raw, scope, is_primary, creator_user_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [id, body.kind, body.value, body.scope, body.isPrimary, ctx.userId],
        );
        const r = await db.query(`SELECT ${CONTACT_COLS} FROM candidate_contacts WHERE id=$1`, [ins.rows[0].id]);
        // The value itself is personal data: the audit trail records the kind only (docs/05 redaction list).
        await audit(db, ctx.userId, "candidate.contact_added", "candidate", id, { contactId: ins.rows[0].id, kind: body.kind }, req.id);
        return { status: 201, body: toContact(r.rows[0]) };
      }),
    );
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });

  app.patch(`${base}/contacts/:childId`, async (req) => {
    const ctx = guard(req);
    const { id, childId } = parse(childParam, req.params);
    const { version: ver, archived, value, isPrimary, ...rest } = parse(contactPatch, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      if (isPrimary) {
        const cur = (await db.query("SELECT kind FROM candidate_contacts WHERE id=$1 AND candidate_id=$2", [childId, id])).rows[0];
        if (cur) await db.query("UPDATE candidate_contacts SET is_primary=false WHERE candidate_id=$1 AND kind=$2 AND is_primary AND id<>$3 AND archived_at IS NULL", [id, cur.kind, childId]);
      }
      const params: unknown[] = [];
      const sets = setClause({ ...rest, value, isPrimary }, { value: "value_raw", scope: "scope", isPrimary: "is_primary" }, params);
      if (archived !== undefined) sets.push(archived ? "archived_at = now(), is_primary = false" : "archived_at = NULL");
      if (!sets.length) throw new HttpError(422, "validation.failed", "Nothing to change.");
      params.push(childId, id, ver);
      const r = await db.query(
        `UPDATE candidate_contacts SET ${sets.join(", ")} WHERE id=$${params.length - 2} AND candidate_id=$${params.length - 1} AND version=$${params.length} RETURNING id`,
        params,
      );
      if (!r.rows[0]) return explain(db, "candidate_contacts", id, childId, ver, "Contact");
      await audit(db, ctx.userId, archived ? "candidate.contact_archived" : "candidate.contact_updated", "candidate", id,
        { contactId: childId, fields: Object.keys({ ...rest, ...(value !== undefined ? { value } : {}), ...(isPrimary !== undefined ? { isPrimary } : {}) }) }, req.id);
      return toContact((await db.query(`SELECT ${CONTACT_COLS} FROM candidate_contacts WHERE id=$1`, [childId])).rows[0]);
    });
  });

  // ---- passports ---------------------------------------------------------------------------------------------
  const sealNumber = (raw: string) => {
    const n = normalizePassportNumber(raw);
    if (!n) throw new HttpError(422, "validation.failed", "The passport number must be 5 to 20 letters or digits.", { fields: ["number"] });
    return { enc: encrypt(keys.enc, n), hash: identifierHash(keys.mac, "passport", n), last4: n.slice(-4) };
  };

  app.post(`${base}/passports`, async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(candParam, req.params);
    const body = parse(passportCreate, req.body);
    notFuture(body.issueDate, "issueDate");
    const sealed = sealNumber(body.number);
    const key = requireIdemKey(req.headers["idempotency-key"]);
    // The request hash never contains the clear number: the keyed hash stands in for it.
    const reqHash = sha256Hex(JSON.stringify({ ...body, number: sealed.hash }));
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, `POST /candidates/${id}/passports`, key, reqHash, async () => {
        await requireCandidate(db, id);
        if (body.isCurrent) await visiblePassportClash(db, body.issuingCountry, sealed.hash, id);
        if (body.isCurrent) {
          await db.query("UPDATE passports SET is_current=false WHERE candidate_id=$1 AND is_current AND archived_at IS NULL", [id]);
        }
        const r = await db.query(
          `INSERT INTO passports (candidate_id, number_enc, number_hash, number_last4, issuing_country, authority, issue_date, expiry_date, expiry_confirmed, is_current, creator_user_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${PASSPORT_COLS}`,
          [id, sealed.enc, sealed.hash, sealed.last4, body.issuingCountry, body.authority ?? null, body.issueDate ?? null, body.expiryDate, body.expiryConfirmed, body.isCurrent, ctx.userId],
        ).catch(uniqueViolation);
        await audit(db, ctx.userId, "candidate.passport_added", "candidate", id, { passportId: r.rows[0].id, country: body.issuingCountry }, req.id);
        return { status: 201, body: toPassport(r.rows[0]) };
      }),
    );
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });

  app.patch(`${base}/passports/:childId`, async (req) => {
    const ctx = guard(req);
    const { id, childId } = parse(childParam, req.params);
    const { version: ver, archived, number, isCurrent, ...rest } = parse(passportPatch, req.body);
    notFuture(rest.issueDate, "issueDate");
    const sealed = number !== undefined ? sealNumber(number) : null;
    return withActor(deps.appPool, ctx.userId, async (db) => {
      if (sealed || rest.issuingCountry || isCurrent) {
        const cur = (await db.query("SELECT issuing_country, number_hash, is_current FROM passports WHERE id=$1 AND candidate_id=$2", [childId, id])).rows[0];
        if (cur && (isCurrent ?? cur.is_current)) {
          await visiblePassportClash(db, rest.issuingCountry ?? cur.issuing_country, sealed?.hash ?? cur.number_hash, id, childId);
        }
      }
      if (isCurrent) {
        await db.query("UPDATE passports SET is_current=false WHERE candidate_id=$1 AND is_current AND id<>$2 AND archived_at IS NULL", [id, childId]);
      }
      const params: unknown[] = [];
      const sets = setClause({ ...rest, isCurrent }, {
        issuingCountry: "issuing_country", authority: "authority", issueDate: "issue_date", expiryDate: "expiry_date", expiryConfirmed: "expiry_confirmed",
        verificationStatus: "verification_status", isCurrent: "is_current",
      }, params);
      if (sealed) {
        params.push(sealed.enc, sealed.hash, sealed.last4);
        sets.push(`number_enc = $${params.length - 2}`, `number_hash = $${params.length - 1}`, `number_last4 = $${params.length}`);
      }
      if (archived !== undefined) sets.push(archived ? "archived_at = now(), is_current = false" : "archived_at = NULL");
      if (!sets.length) throw new HttpError(422, "validation.failed", "Nothing to change.");
      params.push(childId, id, ver);
      const r = await db.query(
        `UPDATE passports SET ${sets.join(", ")} WHERE id=$${params.length - 2} AND candidate_id=$${params.length - 1} AND version=$${params.length} RETURNING ${PASSPORT_COLS}`,
        params,
      ).catch(uniqueViolation);
      if (!r.rows[0]) return explain(db, "passports", id, childId, ver, "Passport");
      const action = archived ? "candidate.passport_archived"
        : rest.verificationStatus && rest.verificationStatus !== "unverified" && r.rows[0].verification_status === rest.verificationStatus
          ? `candidate.passport_${rest.verificationStatus}` : "candidate.passport_updated";
      const fields = [...Object.keys(rest).filter((k) => (rest as Record<string, unknown>)[k] !== undefined),
        ...(sealed ? ["number"] : []), ...(isCurrent !== undefined ? ["isCurrent"] : [])];
      await audit(db, ctx.userId, action, "candidate", id, { passportId: childId, fields }, req.id);
      return toPassport(r.rows[0]);
    });
  });

  /**
   * The full number, for staff allowed to read identity documents. Every read is audited (docs/05), and each user may
   * reveal at most `revealsPerHour` numbers an hour (audit S-08): a stolen session cannot harvest the passport register.
   * The limit is counted per signed-in user, after authentication (preHandler), and shared by every API replica.
   */
  const revealLimit = { config: { rateLimit: {
    max: deps.revealsPerHour ?? 30, timeWindow: "1 hour", hook: "preHandler" as const,
    keyGenerator: (req: FastifyRequest) => `passport-reveal:${req.auth?.userId ?? req.ip}`,
  } } };
  app.get(`${base}/passports/:childId/number`, revealLimit, async (req) => {
    const ctx = guard(req);
    const { id, childId } = parse(childParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const r = await db.query(
        "SELECT number_enc, gb.candidate_scope('candidate:view_identity', candidate_id) AS allowed FROM passports WHERE id=$1 AND candidate_id=$2",
        [childId, id],
      );
      const row = r.rows[0];
      if (!row) throw notFound("Passport");
      if (!row.allowed) throw new HttpError(403, "auth.forbidden", "You do not have permission to see full passport numbers.");
      await audit(db, ctx.userId, "candidate.passport_number_viewed", "candidate", id, { passportId: childId }, req.id);
      return { number: decrypt(keys.enc, row.number_enc) };
    });
  });

  // ---- family --------------------------------------------------------------------------------------------------
  app.post(`${base}/family`, async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(candParam, req.params);
    const body = parse(familyCreate, req.body);
    notFuture(body.dob, "dob");
    const key = requireIdemKey(req.headers["idempotency-key"]);
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, `POST /candidates/${id}/family`, key, sha256Hex(JSON.stringify(body)), async () => {
        await requireCandidate(db, id);
        const r = await db.query(
          `INSERT INTO family_members (candidate_id, relation, given_names, family_name, dob, birth_place, gender, in_care, as_printed, creator_user_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${FAMILY_COLS}`,
          [id, body.relation, body.givenNames, body.familyName ?? null, body.dob ?? null, body.birthPlace ?? null, body.gender, body.inCare, body.asPrinted, ctx.userId],
        ).catch(uniqueViolation);
        await audit(db, ctx.userId, "candidate.family_added", "candidate", id, { familyMemberId: r.rows[0].id, relation: body.relation }, req.id);
        return { status: 201, body: toFamily(r.rows[0]) };
      }),
    );
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });

  app.patch(`${base}/family/:childId`, async (req) => {
    const ctx = guard(req);
    const { id, childId } = parse(childParam, req.params);
    const { version: ver, archived, ...rest } = parse(familyPatch, req.body);
    notFuture(rest.dob, "dob");
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const params: unknown[] = [];
      const sets = setClause(rest, {
        relation: "relation", givenNames: "given_names", familyName: "family_name", dob: "dob", birthPlace: "birth_place",
        gender: "gender", inCare: "in_care", asPrinted: "as_printed",
      }, params);
      if (archived !== undefined) sets.push(archived ? "archived_at = now()" : "archived_at = NULL");
      if (!sets.length) throw new HttpError(422, "validation.failed", "Nothing to change.");
      params.push(childId, id, ver);
      const r = await db.query(
        `UPDATE family_members SET ${sets.join(", ")} WHERE id=$${params.length - 2} AND candidate_id=$${params.length - 1} AND version=$${params.length} RETURNING ${FAMILY_COLS}`,
        params,
      ).catch(uniqueViolation);
      if (!r.rows[0]) return explain(db, "family_members", id, childId, ver, "Family member");
      await audit(db, ctx.userId, archived ? "candidate.family_archived" : "candidate.family_updated", "candidate", id,
        { familyMemberId: childId, fields: Object.keys(rest).filter((k) => (rest as Record<string, unknown>)[k] !== undefined) }, req.id);
      return toFamily(r.rows[0]);
    });
  });
}
