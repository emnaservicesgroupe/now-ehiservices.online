import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import type { AuthContext } from "./auth";

// Agencies, who is responsible for each relationship, follow-ups, and the agency link on a candidate
// (blueprint §10, C03, C04). Every write goes through the SECURITY DEFINER functions of migration 0018.

const idParam = z.strictObject({ id: z.uuid() });
const country = z.string().trim().regex(/^[A-Za-z]{2}$/).transform((s) => s.toUpperCase());
const opt = (max: number) => z.string().trim().max(max).optional();
const createBody = z.strictObject({
  legalEntityId: z.uuid(), name: z.string().trim().min(2).max(160), country,
  city: opt(120), address: opt(300), contactPerson: opt(120), phone: opt(40), whatsapp: opt(40), email: opt(254),
  website: opt(300), notes: opt(2000), parentAgencyId: z.uuid().optional(),
});
const patchBody = z.strictObject({
  version: z.number().int().positive(),
  name: z.string().trim().min(2).max(160).optional(), country: country.optional(),
  city: opt(120), address: opt(300), contactPerson: opt(120), phone: opt(40), whatsapp: opt(40), email: opt(254),
  website: opt(300), notes: opt(2000),
  status: z.enum(["draft", "active", "suspended", "archived"]).optional(),
  needsReview: z.boolean().optional(),
});
const listQuery = z.strictObject({
  q: z.string().trim().min(1).max(100).optional(),
  country: country.optional(),
  status: z.enum(["draft", "active", "suspended", "archived"]).optional(),
  owner: z.union([z.enum(["me", "unassigned"]), z.uuid()]).optional(),
  followUp: z.enum(["today", "overdue"]).optional(),
  review: z.enum(["1"]).optional(),
  parent: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
const reassignBody = z.strictObject({ version: z.number().int().positive(), userId: z.uuid().nullable(), reason: z.string().trim().max(500) });
const followUpBody = z.strictObject({ dueAt: z.iso.datetime({ offset: true }), purpose: z.string().trim().min(3).max(300) });
const followUpChange = z.strictObject({
  version: z.number().int().positive(), action: z.enum(["done", "reschedule", "cancel"]),
  note: z.string().trim().max(1000), dueAt: z.iso.datetime({ offset: true }).optional(),
});
const followUpList = z.strictObject({ due: z.enum(["today", "overdue", "open"]).default("open"), all: z.enum(["1"]).optional() });
const money = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, "Use a number with at most 2 decimals");
const currency = z.string().trim().regex(/^[A-Za-z]{3}$/).transform((s) => s.toUpperCase());
const parentBody = z.strictObject({ parentAgencyId: z.uuid().nullable(), reason: z.string().trim().max(500).optional() });
const dealBody = z.strictObject({
  buyPrice: money, sellPrice: money.optional(), currency, advance: money.optional(), fullPaymentDays: z.number().int().min(0).max(730).default(30),
  validFrom: z.iso.date().optional(), notes: opt(500),
}).refine((b) => !b.advance || Number(b.advance) <= Number(b.buyPrice), { path: ["advance"], message: "Cannot be more than the price" });
const termsBody = z.strictObject({
  buyPrice: money, sellPrice: money.optional(), currency, advance: money.optional(), fullPaymentDue: z.iso.date().optional(),
  reason: z.string().trim().min(3).max(500),
}).refine((b) => !b.advance || Number(b.advance) <= Number(b.buyPrice), { path: ["advance"], message: "Cannot be more than the price" });
const dueBody = z.strictObject({ fullPaymentDue: z.iso.date(), reason: z.string().trim().min(3).max(500) });
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v).toFixed(2));
const linkBody = z.strictObject({ agencyId: z.uuid().nullable(), reason: z.string().trim().max(500).optional() });

const COLS = `a.id, a.legal_entity_id, a.name, a.country, a.city, a.address, a.contact_person, a.phone, a.whatsapp, a.email, a.website,
  a.notes, a.status, a.owner_user_id, a.needs_review, a.created_at, a.updated_at, a.version,
  (SELECT display_name FROM users u WHERE u.id = a.owner_user_id) AS owner_name,
  (SELECT display_name FROM users u WHERE u.id = a.creator_user_id) AS creator_name,
  (SELECT min(f.due_at) FROM agency_follow_ups f WHERE f.agency_id = a.id AND f.state = 'open') AS next_follow_up,
  (SELECT max(v.at) FROM agency_events v WHERE v.agency_id = a.id) AS last_change,
  (SELECT count(*)::int FROM candidates c WHERE c.agency_id = a.id) AS candidate_count,
  a.parent_agency_id, (SELECT pa.name FROM agencies pa WHERE pa.id = a.parent_agency_id) AS parent_name,
  (SELECT count(*)::int FROM agencies s WHERE s.parent_agency_id = a.id AND s.status <> 'archived') AS sub_count`;
type Row = Record<string, any>;
const toAgency = (r: Row) => ({
  id: r.id, legalEntityId: r.legal_entity_id, name: r.name, country: r.country, city: r.city, address: r.address,
  contactPerson: r.contact_person, phone: r.phone, whatsapp: r.whatsapp, email: r.email, website: r.website, notes: r.notes,
  status: r.status, owner: r.owner_user_id ? { id: r.owner_user_id, name: r.owner_name } : null, creatorName: r.creator_name,
  needsReview: r.needs_review, nextFollowUp: r.next_follow_up, lastChange: r.last_change, candidateCount: r.candidate_count,
  createdAt: r.created_at, updatedAt: r.updated_at, version: r.version,
  parent: r.parent_agency_id ? { id: r.parent_agency_id, name: r.parent_name } : null, subAgencyCount: r.sub_count ?? 0,
});
const FCOLS = `f.id, f.agency_id, a.name AS agency_name, f.assignee_user_id, (SELECT display_name FROM users u WHERE u.id = f.assignee_user_id) AS assignee_name,
  f.due_at, f.purpose, f.state, f.outcome, f.created_at, f.closed_at, f.version`;
const toFollowUp = (r: Row) => ({
  id: r.id, agency: { id: r.agency_id, name: r.agency_name }, assignee: r.assignee_user_id ? { id: r.assignee_user_id, name: r.assignee_name } : null,
  dueAt: r.due_at, purpose: r.purpose, state: r.state, outcome: r.outcome, createdAt: r.created_at, closedAt: r.closed_at, version: r.version,
});

const versionConflict = (e: any): never => {
  if (e?.code === "P0001" && e.hint === "conflict.version") {
    throw new HttpError(409, "conflict.version", "This record was changed by someone else.", { currentVersion: Number(e.detail) });
  }
  throw e;
};

export function registerAgencyRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  const one = async (db: any, id: string) => {
    const row = (await db.query(`SELECT ${COLS} FROM agencies a WHERE a.id=$1`, [id])).rows[0];
    if (!row) throw notFound("Agency");
    return toAgency(row);
  };
  const oneFollowUp = async (db: any, id: string) => {
    const row = (await db.query(`SELECT ${FCOLS} FROM agency_follow_ups f JOIN agencies a ON a.id = f.agency_id WHERE f.id=$1`, [id])).rows[0];
    if (!row) throw notFound("Follow-up");
    return toFollowUp(row);
  };

  app.get("/api/v1/agencies", async (req) => {
    const ctx = guard(req);
    const q = parse(listQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const where: string[] = []; const params: unknown[] = [];
      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
      if (q.q) where.push(`(a.name ILIKE ${p(`%${q.q.replace(/[\\%_]/g, (c) => "\\" + c)}%`)} OR a.city ILIKE $${params.length})`);
      if (q.country) where.push(`a.country = ${p(q.country)}`);
      if (q.status) where.push(`a.status = ${p(q.status)}`); else where.push("a.status <> 'archived'");
      if (q.owner === "me") where.push(`a.owner_user_id = ${p(ctx.userId)}`);
      else if (q.owner === "unassigned") where.push("a.owner_user_id IS NULL");
      else if (q.owner) where.push(`a.owner_user_id = ${p(q.owner)}`);
      if (q.review) where.push("a.needs_review");
      if (q.parent) where.push(`a.parent_agency_id = ${p(q.parent)}`);
      // Days are Tirana days, so "today" means the same thing for everyone in the office.
      if (q.followUp === "overdue") {
        where.push("EXISTS (SELECT 1 FROM agency_follow_ups f WHERE f.agency_id = a.id AND f.state='open' AND f.due_at < date_trunc('day', now() AT TIME ZONE 'Europe/Tirane') AT TIME ZONE 'Europe/Tirane')");
      } else if (q.followUp === "today") {
        where.push(`EXISTS (SELECT 1 FROM agency_follow_ups f WHERE f.agency_id = a.id AND f.state='open'
          AND (f.due_at AT TIME ZONE 'Europe/Tirane')::date = (now() AT TIME ZONE 'Europe/Tirane')::date)`);
      }
      const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const total = Number((await db.query(`SELECT count(*) AS n FROM agencies a ${w}`, params)).rows[0].n);
      const rows = (await db.query(`SELECT ${COLS} FROM agencies a ${w} ORDER BY lower(a.name), a.id LIMIT ${p(q.limit)}`, params)).rows;
      return { items: rows.map(toAgency), total };
    });
  });

  app.post("/api/v1/agencies", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(createBody, req.body);
    const created = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.create_agency($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS id",
        [b.legalEntityId, b.name, b.country, b.city ?? null, b.address ?? null, b.contactPerson ?? null, b.phone ?? null,
         b.whatsapp ?? null, b.email ?? null, b.website ?? null, b.notes ?? null])).rows[0].id as string;
      if (b.parentAgencyId) await db.query("SELECT gb.set_agency_parent($1,$2,NULL)", [id, b.parentAgencyId]);
      return await one(db, id);
    });
    return reply.code(201).send(created);
  });

  // ── sub-agencies and agency deals (migration 0027)
  app.post("/api/v1/agencies/:id/parent", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(parentBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_agency_parent($1,$2,$3)", [id, b.parentAgencyId, b.reason ?? null]);
      return one(db, id);
    });
  });
  const deals = async (db: any, id: string) => ({
    items: (await db.query("SELECT d.*, d.valid_from::text AS vf, d.valid_to::text AS vt FROM gb.agency_deal_list($1) d", [id])).rows.map((d: Row) => ({
      id: d.id, buyPrice: num(d.buy_price), sellPrice: num(d.sell_price), currency: d.currency, advance: num(d.advance),
      fullPaymentDays: d.full_payment_days, validFrom: d.vf, validTo: d.vt, notes: d.notes, createdByName: d.created_by_name, createdAt: d.created_at,
    })),
  });
  app.get("/api/v1/agencies/:id/deals", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, (db) => deals(db, id));
  });
  app.post("/api/v1/agencies/:id/deals", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(dealBody, req.body);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_agency_deal($1,$2)", [id, JSON.stringify(b)]);
      return deals(db, id);
    });
    return reply.code(201).send(out);
  });
  const terms = async (db: any, candidate: string) => {
    const t = (await db.query("SELECT t.*, t.full_payment_due::text AS due FROM gb.candidate_agency_terms($1) t", [candidate])).rows[0];
    if (!t) return { terms: null };
    return {
      terms: {
        agency: { id: t.agency_id, name: t.agency_name }, parentName: t.parent_name, state: t.terms_state as "unset" | "set" | "hidden",
        buyPrice: num(t.buy_price), sellPrice: num(t.sell_price), advance: num(t.advance), currency: t.currency, paid: num(t.paid),
        balance: num(t.balance), fullPaymentDue: t.due, overdue: t.overdue === true, paidInFull: t.paid_in_full === true,
        reason: t.reason, setByName: t.set_by_name, setAt: t.set_at, canSee: t.can_see === true,
      },
    };
  };
  app.get("/api/v1/candidates/:id/agency-terms", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, (db) => terms(db, id));
  });
  app.post("/api/v1/candidates/:id/agency-terms", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(termsBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_candidate_agency_terms($1,$2)", [id, JSON.stringify(b)]);
      return terms(db, id);
    });
  });
  app.post("/api/v1/candidates/:id/agency-terms/due", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(dueBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_agency_payment_due($1,$2,$3)", [id, b.fullPaymentDue, b.reason]);
      return terms(db, id);
    });
  });

  // Who the owner can make responsible (the owner only).
  app.get("/api/v1/agencies/assignees", async (req) => {
    const ctx = guard(req);
    if (!ctx.isOwner) throw new HttpError(403, "auth.forbidden", "Only the owner can reassign an agency.");
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      users: (await db.query("SELECT id, name FROM gb.reassign_options(NULL) WHERE kind = 'user'")).rows,
    }));
  });

  app.get("/api/v1/agencies/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, (db) => one(db, id));
  });

  app.patch("/api/v1/agencies/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const { version, ...rest } = parse(patchBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.update_agency($1,$2,$3)", [id, version, JSON.stringify(rest)]).catch(versionConflict);
      return one(db, id);
    });
  });

  app.post("/api/v1/agencies/:id/reassign", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(reassignBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.reassign_agency($1,$2,$3,$4)", [id, b.version, b.userId, b.reason]).catch(versionConflict);
      return one(db, id);
    });
  });

  app.get("/api/v1/agencies/:id/history", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await one(db, id);
      const rows = (await db.query(
        `SELECT v.id, v.kind, v.detail, v.reason, v.at, u.display_name AS actor,
                (SELECT display_name FROM users x WHERE x.id::text = v.detail->>'from') AS from_name,
                (SELECT display_name FROM users x WHERE x.id::text = v.detail->>'to') AS to_name
           FROM agency_events v JOIN users u ON u.id = v.actor_id WHERE v.agency_id=$1 ORDER BY v.at, v.id`, [id])).rows;
      return { items: rows.map((r) => ({
        id: r.id, kind: r.kind, reason: r.reason, at: r.at, actor: r.actor,
        detail: r.kind === "owner" ? { fromName: r.from_name, toName: r.to_name, followUpsMoved: r.detail.followUpsMoved ?? 0 } : r.detail,
      })) };
    });
  });

  app.get("/api/v1/agencies/:id/candidates", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await one(db, id);
      // Only the candidates this person may see anyway: being responsible for an agency is not access to its candidates.
      const rows = (await db.query(
        "SELECT id, file_no, given_names, family_name FROM candidates WHERE agency_id=$1 AND merged_into IS NULL ORDER BY created_at DESC LIMIT 200", [id])).rows;
      return { items: rows.map((r) => ({ id: r.id, fileNo: r.file_no, name: `${r.given_names} ${r.family_name}` })) };
    });
  });

  app.get("/api/v1/agencies/:id/follow-ups", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await one(db, id);
      const rows = (await db.query(`SELECT ${FCOLS} FROM agency_follow_ups f JOIN agencies a ON a.id = f.agency_id
        WHERE f.agency_id=$1 ORDER BY (f.state = 'open') DESC, f.due_at`, [id])).rows;
      return { items: rows.map(toFollowUp) };
    });
  });

  app.post("/api/v1/agencies/:id/follow-ups", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(followUpBody, req.body);
    const created = await withActor(deps.appPool, ctx.userId, async (db) => {
      const fid = (await db.query("SELECT gb.add_agency_follow_up($1,$2,$3) AS id", [id, b.dueAt, b.purpose])).rows[0].id as string;
      return await oneFollowUp(db, fid);
    });
    return reply.code(201).send(created);
  });

  app.post("/api/v1/agency-follow-ups/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(followUpChange, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.change_agency_follow_up($1,$2,$3,$4,$5)", [id, b.version, b.action, b.note, b.dueAt ?? null]).catch(versionConflict);
      return oneFollowUp(db, id);
    });
  });

  // The daily work list: my open follow-ups that are overdue or due today (Tirana days). The owner may ask for everyone's.
  app.get("/api/v1/agency-follow-ups", async (req) => {
    const ctx = guard(req);
    const q = parse(followUpList, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const where = ["f.state = 'open'"]; const params: unknown[] = [];
      if (!(q.all && ctx.isOwner)) { params.push(ctx.userId); where.push(`f.assignee_user_id = $${params.length}`); }
      const today = "(now() AT TIME ZONE 'Europe/Tirane')::date";
      if (q.due === "overdue") where.push(`(f.due_at AT TIME ZONE 'Europe/Tirane')::date < ${today}`);
      if (q.due === "today") where.push(`(f.due_at AT TIME ZONE 'Europe/Tirane')::date = ${today}`);
      const rows = (await db.query(`SELECT ${FCOLS} FROM agency_follow_ups f JOIN agencies a ON a.id = f.agency_id
        WHERE ${where.join(" AND ")} ORDER BY f.due_at LIMIT 200`, params)).rows;
      return { items: rows.map(toFollowUp) };
    });
  });

  // ───────────── the agency on a candidate ─────────────
  app.get("/api/v1/candidates/:id/agency", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      if (!(await db.query("SELECT 1 FROM candidates WHERE id=$1", [id])).rowCount) throw notFound("Candidate");
      const r = (await db.query("SELECT * FROM gb.candidate_agency($1)", [id])).rows[0];
      return { agency: r ? {
        id: r.agency_id, name: r.name, country: r.country, status: r.status, responsibleName: r.responsible,
        contactsVisible: r.contacts_visible, phone: r.phone, whatsapp: r.whatsapp, email: r.email,
      } : null };
    });
  });

  app.post("/api/v1/candidates/:id/agency", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(linkBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_candidate_agency($1,$2,$3)", [id, b.agencyId, b.reason ?? null]);
      const r = (await db.query("SELECT * FROM gb.candidate_agency($1)", [id])).rows[0];
      return { agency: r ? { id: r.agency_id, name: r.name, country: r.country, status: r.status, responsibleName: r.responsible,
                             contactsVisible: r.contacts_visible, phone: r.phone, whatsapp: r.whatsapp, email: r.email } : null };
    });
  });
}
