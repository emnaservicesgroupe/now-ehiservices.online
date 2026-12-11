import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import type { AuthContext } from "./auth";

// Partner price rules and the price agreement saved on each application (blueprint §12, T05, T33-T35).
// Every write goes through the SECURITY DEFINER functions of migration 0019. Amounts travel as decimal strings, never floats.

const idParam = z.strictObject({ id: z.uuid() });
const amount = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, "Use a number with at most 2 decimals");
const currency = z.string().trim().regex(/^[A-Za-z]{3}$/).transform((s) => s.toUpperCase());
const country = z.string().trim().regex(/^[A-Za-z]{2}$/).transform((s) => s.toUpperCase());
const day = z.iso.date();
const createBody = z.strictObject({
  legalEntityId: z.uuid(),
  partnerKind: z.enum(["agency", "employer"]), partnerId: z.uuid(),
  mode: z.enum(["priced", "free"]).default("priced"), amount: amount.optional(), currency,
  jobId: z.uuid().optional(), destinationCountry: country.optional(), departmentId: z.uuid().optional(),
  profession: z.string().trim().min(2).max(120).optional(),
  validFrom: day.optional(), validTo: day.optional(),
  agreementRef: z.string().trim().max(120).optional(), notes: z.string().trim().max(1000).optional(),
}).refine((b) => b.mode === "free" || b.amount !== undefined, { path: ["amount"], message: "Required" })
  .refine((b) => b.mode === "priced" || b.partnerKind === "employer", { path: ["mode"], message: "Only an employer can be free" })
  .refine((b) => !b.jobId || (!b.destinationCountry && !b.departmentId && !b.profession), { path: ["jobId"], message: "An offer price has no other criteria" });
const patchBody = z.strictObject({
  version: z.number().int().positive(),
  mode: z.enum(["priced", "free"]).optional(), amount: amount.optional(), currency: currency.optional(),
  validFrom: day.optional(), validTo: day.nullable().optional(), status: z.enum(["active", "inactive"]).optional(),
  agreementRef: z.string().trim().max(120).optional(), notes: z.string().trim().max(1000).optional(),
  reason: z.string().trim().max(500).optional(),
});
const listQuery = z.strictObject({
  partnerKind: z.enum(["agency", "employer"]).optional(), partnerId: z.uuid().optional(),
  status: z.enum(["active", "inactive", "all"]).default("active"),
});
const contextQuery = z.strictObject({
  jobId: z.uuid().optional(), country: country.optional(), profession: z.string().trim().min(2).max(120).optional(), on: day.optional(),
});
const saveBody = z.strictObject({
  jobId: z.uuid().optional(), country: country.optional(), profession: z.string().trim().min(2).max(120).optional(), on: day.optional(),
  saleOverride: z.strictObject({ amount, currency }).optional(),
  costOverride: z.strictObject({ mode: z.enum(["paid", "free"]), amount: amount.optional(), currency })
    .refine((c) => c.mode === "free" || c.amount !== undefined, { path: ["amount"], message: "Required" }).optional(),
  reason: z.string().trim().max(500).optional(),
});

const RCOLS = `r.id, r.legal_entity_id, r.partner_kind, r.direction, r.agency_id, r.employer_id,
  coalesce((SELECT a.name FROM agencies a WHERE a.id = r.agency_id), (SELECT e.name FROM employers e WHERE e.id = r.employer_id)) AS partner_name,
  r.mode, r.amount::text AS amount, r.currency, r.job_id, (SELECT j.title FROM jobs j WHERE j.id = r.job_id) AS job_title,
  r.destination_country, r.department_id, (SELECT d.name FROM gb.department_names(ARRAY[r.department_id]) d) AS department_name, r.profession,
  r.valid_from::text AS valid_from, r.valid_to::text AS valid_to, r.status, r.agreement_ref, r.notes, gb.price_rule_rank(r) AS rank,
  (SELECT display_name FROM users u WHERE u.id = r.created_by) AS created_by_name, r.created_at, r.updated_at, r.version`;
type Row = Record<string, any>;
const level = (rank: number) => (rank >= 100 ? "offer" : rank > 0 ? "criteria" : "default");
const toRule = (r: Row) => ({
  id: r.id, legalEntityId: r.legal_entity_id, partnerKind: r.partner_kind, direction: r.direction,
  partner: { id: r.agency_id ?? r.employer_id, name: r.partner_name },
  mode: r.mode, amount: r.amount, currency: r.currency,
  job: r.job_id ? { id: r.job_id, title: r.job_title } : null, destinationCountry: r.destination_country,
  department: r.department_id ? { id: r.department_id, name: r.department_name } : null, profession: r.profession,
  level: level(r.rank), validFrom: r.valid_from, validTo: r.valid_to, status: r.status, agreementRef: r.agreement_ref, notes: r.notes,
  createdByName: r.created_by_name, createdAt: r.created_at, updatedAt: r.updated_at, version: r.version,
});
const toAgreement = (r: Row) => ({
  id: r.id, current: r.current, pricedOn: r.priced_on, jobId: r.job_id, destinationCountry: r.destination_country, profession: r.profession,
  sale: { state: r.sale_state, amount: r.sale_amount, currency: r.sale_currency, overridden: r.sale_overridden, visible: r.sale_visible },
  cost: { state: r.cost_state, amount: r.cost_amount, currency: r.cost_currency, overridden: r.cost_overridden, visible: r.cost_visible },
  margin: { state: r.margin_state, amount: r.margin_amount, currency: r.margin_currency },
  reason: r.reason, createdByName: r.created_by_name, createdAt: r.created_at,
});
const AGREEMENT_SQL = `SELECT id, current, priced_on::text AS priced_on, job_id, destination_country, profession,
  sale_state, sale_amount::text AS sale_amount, sale_currency, sale_overridden, sale_visible,
  cost_state, cost_amount::text AS cost_amount, cost_currency, cost_overridden, cost_visible,
  margin_state, margin_amount::text AS margin_amount, margin_currency, reason, created_by_name, created_at
  FROM gb.price_agreements_for($1)`;

const versionConflict = (e: any): never => {
  if (e?.code === "P0001" && e.hint === "conflict.version") {
    throw new HttpError(409, "conflict.version", "This record was changed by someone else.", { currentVersion: Number(e.detail) });
  }
  throw e;
};

export function registerPriceRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  const one = async (db: any, id: string) => {
    const row = (await db.query(`SELECT ${RCOLS} FROM price_rules r WHERE r.id=$1`, [id])).rows[0];
    if (!row) throw notFound("Price rule");
    return toRule(row);
  };

  // Lists only the directions the caller may see (sale rules with price:view_sale, cost rules with price:view_cost).
  app.get("/api/v1/price-rules", async (req) => {
    const ctx = guard(req);
    const q = parse(listQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const where: string[] = []; const params: unknown[] = [];
      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
      if (q.partnerKind) where.push(`r.partner_kind = ${p(q.partnerKind)}`);
      if (q.partnerId) where.push(`(r.agency_id = ${p(q.partnerId)} OR r.employer_id = $${params.length})`);
      if (q.status !== "all") where.push(`r.status = ${p(q.status)}`);
      const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const rows = (await db.query(`SELECT ${RCOLS} FROM price_rules r ${w}
        ORDER BY r.partner_kind, partner_name, gb.price_rule_rank(r) DESC, r.valid_from DESC, r.id LIMIT 500`, params)).rows;
      return { items: rows.map(toRule) };
    });
  });

  app.post("/api/v1/price-rules", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(createBody, req.body);
    const { legalEntityId, ...rest } = b;
    const created = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.create_price_rule($1, $2::jsonb) AS id", [legalEntityId, JSON.stringify(rest)])).rows[0].id as string;
      return await one(db, id);
    });
    return reply.code(201).send(created);
  });

  app.patch("/api/v1/price-rules/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const { version, ...rest } = parse(patchBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.update_price_rule($1,$2,$3::jsonb)", [id, version, JSON.stringify(rest)]).catch(versionConflict);
      return await one(db, id);
    });
  });

  app.get("/api/v1/price-rules/:id/history", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await one(db, id);
      const rows = (await db.query(`SELECT e.id, e.kind, e.detail, e.reason, e.at, u.display_name AS actor
        FROM price_rule_events e JOIN users u ON u.id = e.actor_id WHERE e.rule_id = $1 ORDER BY e.at DESC, e.id`, [id])).rows;
      return { items: rows.map((r: Row) => ({ id: r.id, kind: r.kind, detail: r.detail, reason: r.reason, at: r.at, actorName: r.actor })) };
    });
  });

  // What the rules would give now (nothing is saved), plus the agreements already saved on the application.
  app.get("/api/v1/applications/:id/price", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const q = parse(contextQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const suggestion = (await db.query("SELECT gb.price_suggest($1,$2,$3,$4,$5::date) AS s",
        [id, q.jobId ?? null, q.country ?? null, q.profession ?? null, q.on ?? new Date().toISOString().slice(0, 10)])).rows[0].s;
      const agreements = (await db.query(AGREEMENT_SQL, [id])).rows.map(toAgreement);
      return { suggestion, agreements };
    });
  });

  app.post("/api/v1/applications/:id/price", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(saveBody, req.body);
    const saved = await withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.save_price_agreement($1,$2::jsonb)", [id, JSON.stringify(b)]);
      return { agreements: (await db.query(AGREEMENT_SQL, [id])).rows.map(toAgreement) };
    });
    return reply.code(201).send(saved);
  });
}
