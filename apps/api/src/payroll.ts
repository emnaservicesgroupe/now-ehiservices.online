import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import type { AuthContext } from "./auth";

// Phase G: configurable commissions, staff advances, the monthly payroll statement and the per-employee / per-department report
// (migration 0046). Nothing here carries a default rate or salary: the owner defines every rule. Setting, approving, paying and
// cancelling are owner-only inside the database functions; the owner or whoever holds salary:view reads, and each person reads
// their own commissions and advances (row-level security decides, never this file).

const idParam = z.strictObject({ id: z.uuid() });
const entityQuery = z.strictObject({ legalEntityId: z.uuid() });
const amount = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, "Use a number with at most 2 decimals").refine((v) => Number(v) > 0, "Must be more than 0");
const currency = z.string().trim().regex(/^[A-Za-z]{3}$/).transform((s) => s.toUpperCase());
const month = z.string().regex(/^\d{4}-\d{2}$/);
const note = z.string().trim().max(300).optional();

const ruleBody = z.strictObject({
  legalEntityId: z.uuid(),
  name: z.string().trim().min(2).max(80),
  method: z.enum(["percent", "fixed"]),
  basis: z.enum(["sale_price", "collected", "margin"]).optional(),
  percent: z.string().trim().regex(/^\d{1,3}(\.\d{1,4})?$/).refine((v) => Number(v) > 0 && Number(v) <= 100, "Between 0 and 100").optional(),
  fixedAmount: amount.optional(),
  fixedCurrency: currency.optional(),
  userId: z.uuid().optional(),
  serviceId: z.uuid().optional(),
  triggerEvent: z.enum(["manual", "payment_confirmed", "agreement_signed", "visa_decision", "arrival", "work_start"]).default("manual"),
  note,
}).superRefine((b, ctx) => {
  if (b.method === "percent") {
    if (!b.basis) ctx.addIssue({ code: "custom", path: ["basis"], message: "Pick what the percentage is taken from" });
    if (!b.percent) ctx.addIssue({ code: "custom", path: ["percent"], message: "Enter the percentage" });
    if (b.fixedAmount || b.fixedCurrency) ctx.addIssue({ code: "custom", path: ["fixedAmount"], message: "A percentage rule has no fixed amount" });
  } else {
    if (!b.fixedAmount) ctx.addIssue({ code: "custom", path: ["fixedAmount"], message: "Enter the fixed amount" });
    if (!b.fixedCurrency) ctx.addIssue({ code: "custom", path: ["fixedCurrency"], message: "Pick the currency" });
    if (b.basis || b.percent) ctx.addIssue({ code: "custom", path: ["percent"], message: "A fixed rule has no percentage" });
  }
});
const accrueBody = z.strictObject({ ruleId: z.uuid(), userId: z.uuid().optional(), costAmount: z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/).optional(), note });
const commissionsQuery = z.strictObject({
  legalEntityId: z.uuid(), status: z.enum(["pending", "approved", "paid", "cancelled"]).optional(), userId: z.uuid().optional(), month: month.optional(),
});
const commissionAction = z.strictObject({
  version: z.number().int().positive(), action: z.enum(["approve", "pay", "cancel"]),
  payrollMonth: month.optional(), reason: z.string().trim().max(300).optional(),
}).superRefine((b, ctx) => {
  if (b.action === "approve" && !b.payrollMonth) ctx.addIssue({ code: "custom", path: ["payrollMonth"], message: "Pick the payroll month" });
  if (b.action === "cancel" && (b.reason ?? "").length < 3) ctx.addIssue({ code: "custom", path: ["reason"], message: "Give a reason (3+ characters)" });
});
const advanceBody = z.strictObject({
  legalEntityId: z.uuid(), userId: z.uuid(), amount, currency, givenOn: z.iso.date().optional(),
  reason: z.string().trim().min(3).max(300), expenseId: z.uuid().optional(),
});
const repayBody = z.strictObject({
  amount, method: z.enum(["payroll", "cash"]), payrollMonth: month.optional(), repaidOn: z.iso.date().optional(), note,
}).refine((b) => (b.method === "payroll") === (b.payrollMonth !== undefined), { path: ["payrollMonth"], message: "Only payroll deductions take a month" });
const cancelAdvance = z.strictObject({ version: z.number().int().positive(), reason: z.string().trim().min(3).max(300) });
const advancesQuery = z.strictObject({ legalEntityId: z.uuid(), userId: z.uuid().optional() });
const payrollQuery = z.strictObject({ legalEntityId: z.uuid(), month });
const reportQuery = z.strictObject({ legalEntityId: z.uuid(), from: z.iso.date(), to: z.iso.date() });
const ordersQuery = z.strictObject({ legalEntityId: z.uuid(), q: z.string().trim().max(60).optional() });

type Row = Record<string, any>;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v).toFixed(2));
const versionConflict = (e: any): never => {
  if (e?.code === "P0001" && e.hint === "conflict.version") {
    throw new HttpError(409, "conflict.version", "This record was changed by someone else.", { currentVersion: Number(e.detail) });
  }
  throw e;
};

const toRule = (r: Row) => ({
  id: r.id, name: r.name, method: r.method, basis: r.basis, percent: r.percent === null ? null : String(Number(r.percent)),
  fixedAmount: num(r.fixed_amount), fixedCurrency: r.fixed_currency, userId: r.user_id, userName: r.user_name, serviceId: r.service_id,
  serviceName: r.service_name, triggerEvent: r.trigger_event, note: r.note, retired: r.retired_at !== null, createdAt: r.created_at,
});
const toCommission = (r: Row) => ({
  id: r.id, orderId: r.service_order_id, orderNumber: r.order_number, user: { id: r.user_id, name: r.user_name }, ruleName: r.rule_name,
  method: r.method, basis: r.basis, percent: r.percent === null ? null : String(Number(r.percent)), basisAmount: num(r.basis_amount),
  costAmount: num(r.cost_amount), currency: r.currency, amount: num(r.amount), status: r.status,
  payrollMonth: r.payroll_month_text, note: r.note, cancelReason: r.cancel_reason,
  orderCancelled: r.order_status === "cancelled", createdAt: r.created_at, approvedAt: r.approved_at, paidAt: r.paid_at, version: r.version,
});
const COMMISSION_SQL = `SELECT c.*, to_char(c.payroll_month, 'YYYY-MM') AS payroll_month_text, u.display_name AS user_name,
    (SELECT so.status FROM service_orders so WHERE so.id = c.service_order_id) AS order_status
  FROM commissions c JOIN users u ON u.id = c.user_id`;

export function registerPayrollRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  const audit = (db: any, ctx: AuthContext, req: any, action: string, type: string, id: string, detail: object) =>
    db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,$2,$3,$4,$5,$6)",
      [ctx.userId, action, type, id, JSON.stringify(detail), req.id]);
  const ownerOnly = (ctx: AuthContext) => { if (!ctx.isOwner) throw new HttpError(403, "auth.forbidden", "Only the owner can do this."); };

  // ── rules
  app.get("/api/v1/finance/commission-rules", async (req) => {
    const ctx = guard(req);
    const q = parse(entityQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      items: (await db.query(
        `SELECT r.*, u.display_name AS user_name, s.name AS service_name FROM commission_rules r
           LEFT JOIN users u ON u.id = r.user_id LEFT JOIN services s ON s.id = r.service_id
          WHERE r.legal_entity_id = $1 ORDER BY (r.retired_at IS NOT NULL), r.created_at DESC`, [q.legalEntityId])).rows.map(toRule),
    }));
  });
  app.post("/api/v1/finance/commission-rules", async (req, reply) => {
    const ctx = guard(req);
    ownerOnly(ctx);
    const b = parse(ruleBody, req.body);
    const id = await withActor(deps.appPool, ctx.userId, async (db) => {
      const rid = (await db.query("SELECT gb.commission_rule_create($1,$2) AS id", [b.legalEntityId, JSON.stringify(b)])).rows[0].id as string;
      await audit(db, ctx, req, "commission_rule.created", "commission_rule", rid, { method: b.method, basis: b.basis ?? null, scopedToPerson: Boolean(b.userId) });
      return rid;
    });
    return reply.code(201).send({ id });
  });
  app.post("/api/v1/finance/commission-rules/:id/retire", async (req) => {
    const ctx = guard(req);
    ownerOnly(ctx);
    const { id } = parse(idParam, req.params);
    await withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.commission_rule_retire($1)", [id]);
      await audit(db, ctx, req, "commission_rule.retired", "commission_rule", id, {});
    });
    return { id };
  });

  // ── the requests a commission can be accrued on (owner only; supplier cost is not held on a request)
  app.get("/api/v1/finance/commission-orders", async (req) => {
    const ctx = guard(req);
    ownerOnly(ctx);
    const q = parse(ordersQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      items: (await db.query(
        `SELECT o.id, o.number, o.agreed_price, o.currency, o.responsible_user_id, ru.display_name AS responsible_name, s.id AS service_id, s.name AS service_name,
                c.file_no, (SELECT count(*) FROM commissions k WHERE k.service_order_id = o.id AND k.status <> 'cancelled')::int AS live_commissions
           FROM service_orders o JOIN services s ON s.id = o.service_id JOIN candidates c ON c.id = o.candidate_id
           JOIN users ru ON ru.id = o.responsible_user_id
          WHERE o.legal_entity_id = $1 AND o.status <> 'cancelled' AND o.agreed_price IS NOT NULL
            AND ($2::text IS NULL OR o.number ILIKE '%' || $2 || '%' OR c.file_no ILIKE '%' || $2 || '%')
          ORDER BY o.created_at DESC LIMIT 50`, [q.legalEntityId, q.q ? q.q.replace(/[\\%_]/g, "\\$&") : null])).rows.map((r: Row) => ({
        id: r.id, number: r.number, fileNo: r.file_no, price: num(r.agreed_price), currency: r.currency, serviceId: r.service_id, serviceName: r.service_name,
        responsible: { id: r.responsible_user_id, name: r.responsible_name }, liveCommissions: r.live_commissions,
      })),
    }));
  });

  // ── commissions
  app.get("/api/v1/finance/commissions", async (req) => {
    const ctx = guard(req);
    const q = parse(commissionsQuery, req.query);
    const where = ["c.legal_entity_id = $1"];
    const args: unknown[] = [q.legalEntityId];
    if (q.status) { args.push(q.status); where.push(`c.status = $${args.length}`); }
    if (q.userId) { args.push(q.userId); where.push(`c.user_id = $${args.length}`); }
    if (q.month) { args.push(`${q.month}-01`); where.push(`c.payroll_month = $${args.length}`); }
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      items: (await db.query(`${COMMISSION_SQL} WHERE ${where.join(" AND ")} ORDER BY c.created_at DESC LIMIT 300`, args)).rows.map(toCommission),
    }));
  });
  app.post("/api/v1/finance/commission-orders/:id/commissions", async (req, reply) => {
    const ctx = guard(req);
    ownerOnly(ctx);
    const { id } = parse(idParam, req.params);
    const b = parse(accrueBody, req.body);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const cid = (await db.query("SELECT gb.commission_accrue($1,$2) AS id", [id, JSON.stringify(b)])).rows[0].id as string;
      await audit(db, ctx, req, "commission.accrued", "commission", cid, { orderId: id, ruleId: b.ruleId });
      return toCommission((await db.query(`${COMMISSION_SQL} WHERE c.id = $1`, [cid])).rows[0]);
    });
    return reply.code(201).send(out);
  });
  app.post("/api/v1/finance/commissions/:id/action", async (req) => {
    const ctx = guard(req);
    ownerOnly(ctx);
    const { id } = parse(idParam, req.params);
    const b = parse(commissionAction, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.commission_action($1,$2,$3,$4)", [id, b.version, b.action,
        JSON.stringify({ payrollMonth: b.payrollMonth ? `${b.payrollMonth}-01` : undefined, reason: b.reason })]).catch(versionConflict);
      await audit(db, ctx, req, `commission.${b.action}`, "commission", id, { payrollMonth: b.payrollMonth ?? null });
      const r = (await db.query(`${COMMISSION_SQL} WHERE c.id = $1`, [id])).rows[0] as Row | undefined;
      if (!r) throw notFound("Commission");
      return toCommission(r);
    });
  });

  // ── advances
  const advanceView = async (db: any, where: string, args: unknown[]) => {
    const advances = (await db.query(
      `SELECT a.*, to_char(a.given_on, 'YYYY-MM-DD') AS given_on_text, u.display_name AS user_name,
              (a.amount - coalesce((SELECT sum(r.amount) FROM advance_repayments r WHERE r.advance_id = a.id), 0)) AS owed
         FROM staff_advances a JOIN users u ON u.id = a.user_id WHERE ${where} ORDER BY a.given_on DESC, a.created_at DESC LIMIT 200`, args)).rows as Row[];
    const ids = advances.map((a) => a.id);
    const reps = ids.length ? (await db.query(
      `SELECT r.*, to_char(r.payroll_month, 'YYYY-MM') AS payroll_month_text, to_char(r.repaid_on, 'YYYY-MM-DD') AS repaid_on_text
         FROM advance_repayments r WHERE r.advance_id = ANY($1::uuid[]) ORDER BY r.repaid_on, r.id`, [ids])).rows as Row[] : [];
    return advances.map((a) => ({
      id: a.id, user: { id: a.user_id, name: a.user_name }, amount: num(a.amount), currency: a.currency, givenOn: a.given_on_text, reason: a.reason,
      expenseId: a.expense_id, cancelled: a.cancelled_at !== null, cancelReason: a.cancel_reason,
      balance: a.cancelled_at !== null ? "0.00" : num(a.owed), version: a.version,
      repayments: reps.filter((r) => r.advance_id === a.id).map((r) => ({
        id: String(r.id), amount: num(r.amount), method: r.method, payrollMonth: r.payroll_month_text,
        repaidOn: r.repaid_on_text, note: r.note,
      })),
    }));
  };
  app.get("/api/v1/finance/advances", async (req) => {
    const ctx = guard(req);
    const q = parse(advancesQuery, req.query);
    const args: unknown[] = [q.legalEntityId];
    let where = "a.legal_entity_id = $1";
    if (q.userId) { args.push(q.userId); where += ` AND a.user_id = $${args.length}`; }
    return withActor(deps.appPool, ctx.userId, async (db) => ({ items: await advanceView(db, where, args) }));
  });
  app.post("/api/v1/finance/advances", async (req, reply) => {
    const ctx = guard(req);
    ownerOnly(ctx);
    const b = parse(advanceBody, req.body);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.advance_give($1,$2) AS id", [b.legalEntityId, JSON.stringify(b)])).rows[0].id as string;
      await audit(db, ctx, req, "advance.given", "staff_advance", id, { userId: b.userId, currency: b.currency });
      return (await advanceView(db, "a.id = $1", [id]))[0];
    });
    return reply.code(201).send(out);
  });
  app.post("/api/v1/finance/advances/:id/repay", async (req, reply) => {
    const ctx = guard(req);
    ownerOnly(ctx);
    const { id } = parse(idParam, req.params);
    const b = parse(repayBody, req.body);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const rid = (await db.query("SELECT gb.advance_repay($1,$2) AS id", [id,
        JSON.stringify({ ...b, payrollMonth: b.payrollMonth ? `${b.payrollMonth}-01` : undefined })])).rows[0].id as string;
      await audit(db, ctx, req, "advance.repaid", "staff_advance", id, { repaymentId: String(rid), method: b.method });
      return (await advanceView(db, "a.id = $1", [id]))[0];
    });
    return reply.code(201).send(out);
  });
  app.post("/api/v1/finance/advances/:id/cancel", async (req) => {
    const ctx = guard(req);
    ownerOnly(ctx);
    const { id } = parse(idParam, req.params);
    const b = parse(cancelAdvance, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.advance_cancel($1,$2,$3)", [id, b.version, b.reason]).catch(versionConflict);
      await audit(db, ctx, req, "advance.cancelled", "staff_advance", id, {});
      return (await advanceView(db, "a.id = $1", [id]))[0];
    });
  });

  // ── monthly payroll statement and the people report
  app.get("/api/v1/finance/payroll", async (req) => {
    const ctx = guard(req);
    const q = parse(payrollQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      month: q.month,
      items: (await db.query("SELECT * FROM gb.payroll_statement($1,$2)", [q.legalEntityId, `${q.month}-01`])).rows.map((r: Row) => ({
        userId: r.user_id, name: r.name, currency: r.currency, base: num(r.base), commissions: num(r.commissions), deductions: num(r.deductions),
        net: num(r.net), paid: num(r.paid), pending: num(r.pending), remaining: num(r.remaining), commissionCount: r.commission_count,
        advanceBalance: num(r.advance_balance),
      })),
    }));
  });
  app.get("/api/v1/finance/people-report", async (req) => {
    const ctx = guard(req);
    const q = parse(reportQuery, req.query);
    if (q.from > q.to) throw new HttpError(422, "validation.failed", "The end date is before the start date.", { fields: { to: "Must not be before the start" } });
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const rows = (await db.query("SELECT * FROM gb.people_report($1,$2,$3)", [q.legalEntityId, q.from, q.to])).rows as Row[];
      const people = rows.map((r) => ({
        departmentId: r.department_id, department: r.department_name, userId: r.user_id, name: r.name, currency: r.currency, orders: r.orders,
        saleTotal: num(r.sale_total), collected: num(r.collected), commissions: num(r.commissions), collectedLessCommissions: num(r.collected_less_commissions),
      }));
      // Departments: summed per currency here, never across currencies.
      const byDep = new Map<string, { departmentId: string | null; department: string | null; currency: string; orders: number; saleTotal: number; collected: number; commissions: number }>();
      for (const p of rows) {
        const k = `${p.department_id ?? "none"}|${p.currency}`;
        const d = byDep.get(k) ?? { departmentId: p.department_id, department: p.department_name, currency: p.currency, orders: 0, saleTotal: 0, collected: 0, commissions: 0 };
        d.orders += p.orders; d.saleTotal += Number(p.sale_total); d.collected += Number(p.collected); d.commissions += Number(p.commissions);
        byDep.set(k, d);
      }
      return {
        from: q.from, to: q.to, people,
        departments: [...byDep.values()].map((d) => ({ ...d, saleTotal: d.saleTotal.toFixed(2), collected: d.collected.toFixed(2), commissions: d.commissions.toFixed(2),
          collectedLessCommissions: (d.collected - d.commissions).toFixed(2) })),
        note: "supplier_costs_not_included",
      };
    });
  });
}
