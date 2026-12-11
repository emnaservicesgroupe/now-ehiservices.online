import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { idempotent } from "./idempotency";
import { sha256Hex } from "./security";
import type { AuthContext } from "./auth";

// Recruitment companies, their deals (owner) and where each candidate came from: an agency, a recruitment company,
// a direct employer (no recruitment cost) or directly. Every write goes through the functions of migration 0026.

const idParam = z.strictObject({ id: z.uuid() });
const amount = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, "Use a number with at most 2 decimals");
const currency = z.string().trim().regex(/^[A-Za-z]{3}$/).transform((s) => s.toUpperCase());
const country = z.string().trim().regex(/^[A-Za-z]{2}$/).transform((s) => s.toUpperCase());
const version = z.number().int().positive();
const opt = (max: number) => z.string().trim().max(max).optional();
export const BALANCE_DUE = ["contract_signed", "visa_received", "travelled", "other"] as const;

const recruiterBody = z.strictObject({
  legalEntityId: z.uuid(), name: z.string().trim().min(2).max(160), country, city: opt(80), contactPerson: opt(120),
  phone: opt(40), email: z.email().max(200).optional(), notes: opt(1000),
});
const recruiterPatch = z.strictObject({
  version, name: z.string().trim().min(2).max(160).optional(), country: country.optional(), city: opt(80), contactPerson: opt(120),
  phone: opt(40), email: z.email().max(200).optional(), notes: opt(1000), status: z.enum(["active", "inactive"]).optional(),
});
const dealBody = z.strictObject({
  costPerCandidate: amount, currency, advance: amount.optional(), balanceDue: z.enum(BALANCE_DUE).default("travelled"),
  validFrom: z.iso.date().optional(), notes: opt(500),
}).refine((b) => !b.advance || Number(b.advance) <= Number(b.costPerCandidate), { path: ["advance"], message: "Cannot be more than the cost" });
const listQuery = z.strictObject({ legalEntityId: z.uuid(), all: z.enum(["true", "false"]).optional() });
const sourceBody = z.strictObject({
  kind: z.enum(["direct", "recruiter", "employer"]), partnerId: z.uuid().optional(), reason: z.string().trim().max(500).optional(),
}).refine((b) => (b.kind === "direct") === (b.partnerId === undefined), { path: ["partnerId"], message: "Pick a partner for this source" });
const costBody = z.strictObject({ cost: amount, advance: amount.optional(), currency, reason: z.string().trim().min(3).max(500) })
  .refine((b) => !b.advance || Number(b.advance) <= Number(b.cost), { path: ["advance"], message: "Cannot be more than the cost" });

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

const toRecruiter = (r: Row) => ({
  id: r.id, name: r.name, country: r.country, city: r.city, contactPerson: r.contact_person, phone: r.phone, email: r.email,
  notes: r.notes, status: r.status, version: r.version, candidates: Number(r.candidates),
  deal: r.deal_id ? {
    id: r.deal_id, costPerCandidate: num(r.cost_per_candidate), currency: r.currency, advance: num(r.advance),
    balanceDue: r.balance_due, validFrom: r.vf,
  } : null,
});
async function oneRecruiter(db: PoolClient, entity: string, id: string) {
  const r = (await db.query("SELECT l.*, l.valid_from::text AS vf FROM gb.recruiter_list($1, true) l WHERE l.id = $2", [entity, id])).rows[0];
  if (!r) throw notFound("Recruitment company");
  return toRecruiter(r);
}
async function source(db: PoolClient, candidate: string) {
  const s = (await db.query("SELECT * FROM gb.candidate_source($1)", [candidate])).rows[0];
  if (!s) throw notFound("Candidate");
  return {
    kind: s.kind as "agency" | "recruiter" | "employer" | "direct",
    partner: s.partner_id ? { id: s.partner_id, name: s.partner_name, country: s.partner_country } : null,
    costState: s.cost_state as "none" | "free" | "unset" | "hidden" | "set",
    cost: num(s.cost), advance: num(s.advance), balance: num(s.balance), currency: s.currency, balanceDue: s.balance_due,
    costReason: s.cost_reason, costSetAt: s.cost_set_at, costSetBy: s.cost_set_by, canSeeCost: s.can_see_cost === true,
  };
}

export function registerRecruiterRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  app.get("/api/v1/recruiters", async (req) => {
    const ctx = guard(req);
    const q = parse(listQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const rows = (await db.query("SELECT l.*, l.valid_from::text AS vf FROM gb.recruiter_list($1,$2) l", [q.legalEntityId, q.all === "true"])).rows;
      return { items: rows.map(toRecruiter) };
    });
  });
  app.get("/api/v1/recruiters/options", async (req) => {
    const ctx = guard(req);
    const q = parse(z.strictObject({ legalEntityId: z.uuid() }), req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => ({ items: (await db.query("SELECT * FROM gb.recruiter_options($1)", [q.legalEntityId])).rows }));
  });
  app.post("/api/v1/recruiters", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(recruiterBody, req.body);
    const key = requireIdemKey(req.headers["idempotency-key"]);
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, "POST /recruiters", key, sha256Hex(JSON.stringify(b)), async () => {
        const id = (await db.query("SELECT gb.create_recruiter($1,$2) AS id", [b.legalEntityId, JSON.stringify(b)])).rows[0].id;
        return { status: 201, body: await oneRecruiter(db, b.legalEntityId, id) };
      }));
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });
  app.patch("/api/v1/recruiters/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(recruiterPatch, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.update_recruiter($1,$2,$3)", [id, b.version, JSON.stringify(b)]).catch(versionConflict);
      const e = (await db.query("SELECT legal_entity_id FROM recruiters WHERE id = $1", [id])).rows[0];
      if (!e) throw notFound("Recruitment company");
      return oneRecruiter(db, e.legal_entity_id, id);
    });
  });
  app.get("/api/v1/recruiters/:id/deals", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, (db) => deals(db, id));
  });
  app.post("/api/v1/recruiters/:id/deals", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(dealBody, req.body);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_recruiter_deal($1,$2)", [id, JSON.stringify(b)]);
      return deals(db, id);
    });
    return reply.code(201).send(out);
  });

  app.get("/api/v1/candidates/:id/source", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, (db) => source(db, id));
  });
  app.put("/api/v1/candidates/:id/source", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(sourceBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_candidate_source($1,$2,$3,$4)", [id, b.kind, b.partnerId ?? null, b.reason ?? null]);
      return source(db, id);
    });
  });
  app.post("/api/v1/candidates/:id/recruitment-cost", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(costBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.correct_recruitment_cost($1,$2,$3,$4,$5)", [id, b.cost, b.advance ?? "0", b.currency, b.reason]);
      return source(db, id);
    });
  });
}

async function deals(db: PoolClient, id: string) {
  const rows = (await db.query("SELECT d.*, d.valid_from::text AS vf, d.valid_to::text AS vt FROM gb.recruiter_deal_list($1) d", [id])).rows;
  return {
    items: rows.map((d: Row) => ({
      id: d.id, costPerCandidate: num(d.cost_per_candidate), currency: d.currency, advance: num(d.advance), balanceDue: d.balance_due,
      validFrom: d.vf, validTo: d.vt, notes: d.notes, createdByName: d.created_by_name, createdAt: d.created_at,
    })),
  };
}
