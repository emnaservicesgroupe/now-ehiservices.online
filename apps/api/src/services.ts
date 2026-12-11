import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { idempotent } from "./idempotency";
import { sha256Hex } from "./security";
import type { AuthContext } from "./auth";

// Owner price list per country and service, and service requests with a locked price and the money received on them
// (Mohamed's §15 and the Work Inside Albania pricing rule). Every write goes through the SECURITY DEFINER functions of
// migration 0025. Staff can never send a price: the request bodies below have no price field and are strict.

const idParam = z.strictObject({ id: z.uuid() });
const amount = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, "Use a number with at most 2 decimals");
const currency = z.string().trim().regex(/^[A-Za-z]{3}$/).transform((s) => s.toUpperCase());
const country = z.string().trim().regex(/^[A-Za-z]{2}$/).transform((s) => s.toUpperCase());
const day = z.iso.date();
const version = z.number().int().positive();
export const SERVICE_KINDS = ["employment", "tourism", "study", "family", "residence", "other"] as const;
export const PAY_METHODS = ["cash", "bank_transfer", "card", "mobile_money", "other"] as const;

const serviceBody = z.strictObject({
  legalEntityId: z.uuid(), country, kind: z.enum(SERVICE_KINDS), name: z.string().trim().min(2).max(120), departmentId: z.uuid().optional(),
});
const servicePatch = z.strictObject({ version, name: z.string().trim().min(2).max(120).optional(), status: z.enum(["active", "inactive"]).optional() });
const priceBody = z.strictObject({
  candidatePrice: amount, agencyPrice: amount.optional(), currency, requiredAdvance: amount.optional(),
  validFrom: day.optional(), validTo: day.optional(), notes: z.string().trim().max(500).optional(),
}).refine((b) => !b.requiredAdvance || Number(b.requiredAdvance) <= Number(b.candidatePrice), { path: ["requiredAdvance"], message: "Cannot be more than the price" });
const listQuery = z.strictObject({ legalEntityId: z.uuid(), country: country.optional(), all: z.enum(["true", "false"]).optional() });
const moneyIn = z.strictObject({
  amount, payDate: day.optional(), method: z.enum(PAY_METHODS), cashAccountId: z.uuid(), receivedBy: z.uuid().optional(),
  reference: z.string().trim().max(120).optional(), memo: z.string().trim().max(500).optional(),
});
const orderBody = z.strictObject({
  serviceId: z.uuid(), payer: z.enum(["candidate", "agency"]).default("candidate"), submit: z.boolean().default(true),
  // "First Advance Received": only what was actually received. Leave it out (or 0) when no money came in.
  advance: moneyIn.optional(),
});
const actionBody = z.strictObject({ version, action: z.enum(["submit", "cancel", "refresh_price"]) });
const priceFix = z.strictObject({ version, amount, reason: z.string().trim().min(3).max(500) });
const entityQuery = z.strictObject({ legalEntityId: z.uuid() });

type Row = Record<string, any>;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v).toFixed(2));

const versionConflict = (e: any): never => {
  if (e?.code === "P0001" && e.hint === "conflict.version") {
    throw new HttpError(409, "conflict.version", "This record was changed by someone else.", { currentVersion: Number(e.detail) });
  }
  throw e;
};
function requireIdemKey(key: unknown): string {
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
    throw new HttpError(422, "idempotency.key_required", "An Idempotency-Key header (8-128 URL-safe characters) is required.");
  }
  return key;
}

const toService = (r: Row) => ({
  id: r.id, country: r.country, kind: r.kind, name: r.name, departmentId: r.department_id, status: r.status, version: r.version,
  price: r.price_id ? {
    id: r.price_id, candidatePrice: num(r.candidate_price), agencyPrice: num(r.agency_price), currency: r.currency,
    requiredAdvance: num(r.required_advance), validFrom: r.vf,
  } : null,
});

const ORDER_COLS = `o.id, o.legal_entity_id, o.number, o.candidate_id, o.service_id, s.name AS service_name, s.country, s.kind,
  o.payer_kind, o.agency_id, (SELECT a.name FROM agencies a WHERE a.id = o.agency_id) AS agency_name,
  o.agreed_price, o.currency, o.status, o.responsible_user_id, (SELECT display_name FROM users u WHERE u.id = o.responsible_user_id) AS responsible_name,
  (SELECT display_name FROM users u WHERE u.id = o.created_by) AS created_by_name, o.created_at, o.version,
  o.required_advance, m.confirmed, m.pending, m.remaining, m.paid_in_full`;

async function loadOrders(db: PoolClient, where: string, param: string) {
  const rows = (await db.query(
    `SELECT ${ORDER_COLS} FROM service_orders o JOIN services s ON s.id = o.service_id
       CROSS JOIN LATERAL gb.service_order_money(o.id) m WHERE ${where} ORDER BY o.created_at DESC`, [param])).rows;
  const out = [];
  for (const r of rows) {
    const pays = (await db.query("SELECT p.*, p.pay_date::text AS pd FROM gb.service_order_payments($1) p", [r.id])).rows;
    const changes = (await db.query(
      `SELECT c.from_price, c.to_price, c.currency, c.reason, c.at, (SELECT display_name FROM users u WHERE u.id = c.changed_by) AS by_name
         FROM service_order_price_changes c WHERE c.order_id = $1 ORDER BY c.id`, [r.id])).rows;
    out.push({
      id: r.id, number: r.number, candidateId: r.candidate_id, legalEntityId: r.legal_entity_id,
      service: { id: r.service_id, name: r.service_name, country: r.country, kind: r.kind },
      payer: r.payer_kind, agency: r.agency_id ? { id: r.agency_id, name: r.agency_name } : null,
      priceSet: r.agreed_price !== null, agreedPrice: num(r.agreed_price), currency: r.currency, requiredAdvance: num(r.required_advance),
      confirmedPaid: num(r.confirmed), pendingPaid: num(r.pending), remaining: num(r.remaining), paidInFull: r.paid_in_full === true,
      status: r.status, responsible: { id: r.responsible_user_id, name: r.responsible_name }, createdByName: r.created_by_name,
      createdAt: r.created_at, version: r.version,
      payments: pays.map((p: Row) => ({
        id: p.id, number: p.number, status: p.status, direction: p.direction, payDate: p.pd,
        amount: num(p.amount), currency: p.currency, method: p.method, reference: p.reference,
        receivedByName: p.received_by_name, createdByName: p.created_by_name, confirmedByName: p.confirmed_by_name, version: p.version,
      })),
      priceChanges: changes.map((c: Row) => ({ from: num(c.from_price), to: num(c.to_price), currency: c.currency, reason: c.reason, at: c.at, byName: c.by_name })),
    });
  }
  return out;
}
async function oneOrder(db: PoolClient, id: string) {
  const o = (await loadOrders(db, "o.id = $1", id))[0];
  if (!o) throw notFound("Service request");
  return o;
}

export function registerServiceRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  // ── catalogue and price list
  app.get("/api/v1/services", async (req) => {
    const ctx = guard(req);
    const q = parse(listQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const rows = (await db.query("SELECT l.*, l.valid_from::text AS vf FROM gb.service_list($1,$2,$3) l", [q.legalEntityId, q.country ?? null, q.all === "true"])).rows;
      return { items: rows.map(toService) };
    });
  });
  app.post("/api/v1/services", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(serviceBody, req.body);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.create_service($1,$2) AS id", [b.legalEntityId, JSON.stringify(b)])).rows[0].id;
      return toService((await db.query("SELECT l.*, l.valid_from::text AS vf FROM gb.service_list($1,NULL,true) l WHERE l.id = $2", [b.legalEntityId, id])).rows[0]);
    });
    return reply.code(201).send(out);
  });
  app.patch("/api/v1/services/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(servicePatch, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.update_service($1,$2,$3)", [id, b.version, JSON.stringify(b)]).catch(versionConflict);
      const s = (await db.query("SELECT legal_entity_id FROM services WHERE id = $1", [id])).rows[0];
      return toService((await db.query("SELECT l.*, l.valid_from::text AS vf FROM gb.service_list($1,NULL,true) l WHERE l.id = $2", [s.legal_entity_id, id])).rows[0]);
    });
  });
  app.post("/api/v1/services/:id/prices", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(priceBody, req.body);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_service_price($1,$2)", [id, JSON.stringify(b)]);
      return priceHistory(db, id);
    });
    return reply.code(201).send(out);
  });
  app.get("/api/v1/services/:id/prices", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, (db) => priceHistory(db, id));
  });

  // ── requests on a candidate
  app.get("/api/v1/candidates/:id/service-orders", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => ({ items: await loadOrders(db, "o.candidate_id = $1", id) }));
  });
  app.post("/api/v1/candidates/:id/service-orders", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(orderBody, req.body);
    const key = requireIdemKey(req.headers["idempotency-key"]);
    // A zero advance means "no money received": no payment is created.
    const advance = b.advance && Number(b.advance.amount) > 0 ? b.advance : undefined;
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, `POST /candidates/${id}/service-orders`, key, sha256Hex(JSON.stringify(b)), async () => {
        const orderId = (await db.query("SELECT gb.create_service_order($1,$2,$3,$4) AS id", [id, b.serviceId, b.payer, b.submit])).rows[0].id;
        if (advance) await db.query("SELECT gb.service_order_payment($1,$2)", [orderId, JSON.stringify(advance)]);
        return { status: 201, body: await oneOrder(db, orderId) };
      }));
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });
  app.get("/api/v1/service-orders/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, (db) => oneOrder(db, id));
  });
  app.post("/api/v1/service-orders/:id/payments", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(moneyIn, req.body);
    if (Number(b.amount) <= 0) throw new HttpError(422, "validation.failed", "The amount must be more than 0.", { fields: ["amount"] });
    const key = requireIdemKey(req.headers["idempotency-key"]);
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, `POST /service-orders/${id}/payments`, key, sha256Hex(JSON.stringify(b)), async () => {
        await db.query("SELECT gb.service_order_payment($1,$2)", [id, JSON.stringify(b)]);
        return { status: 201, body: await oneOrder(db, id) };
      }));
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });
  app.post("/api/v1/service-orders/:id/action", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(actionBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.service_order_action($1,$2,$3)", [id, b.version, b.action]).catch(versionConflict);
      return oneOrder(db, id);
    });
  });
  app.post("/api/v1/service-orders/:id/price", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(priceFix, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.service_order_set_price($1,$2,$3,$4)", [id, b.version, b.amount, b.reason]).catch(versionConflict);
      return oneOrder(db, id);
    });
  });
  app.get("/api/v1/finance/cash-accounts", async (req) => {
    const ctx = guard(req);
    const q = parse(entityQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => ({ items: (await db.query("SELECT * FROM gb.cash_accounts($1)", [q.legalEntityId])).rows }));
  });
}

async function priceHistory(db: PoolClient, id: string) {
  const rows = (await db.query("SELECT h.*, h.valid_from::text AS vf, h.valid_to::text AS vt FROM gb.service_price_history($1) h", [id])).rows;
  return {
    items: rows.map((p: Row) => ({
      id: p.id, candidatePrice: num(p.candidate_price), agencyPrice: num(p.agency_price), currency: p.currency, requiredAdvance: num(p.required_advance),
      validFrom: p.vf, validTo: p.vt, notes: p.notes, createdByName: p.created_by_name, createdAt: p.created_at,
    })),
  };
}
