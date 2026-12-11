import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { idempotent } from "./idempotency";
import { sha256Hex } from "./security";
import type { AuthContext } from "./auth";

// Spending, staff salaries and the daily / weekly / monthly report (item 6). Every write goes through the functions of
// migration 0029; who may see what (salaries in particular) is decided by the database.

const idParam = z.strictObject({ id: z.uuid() });
const amount = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, "Use a number with at most 2 decimals").refine((v) => Number(v) > 0, "Must be more than 0");
const currency = z.string().trim().regex(/^[A-Za-z]{3}$/).transform((s) => s.toUpperCase());
const opt = (max: number) => z.string().trim().max(max).optional();
const entityQuery = z.strictObject({ legalEntityId: z.uuid() });

const categoryBody = z.strictObject({ legalEntityId: z.uuid(), name: z.string().trim().min(2).max(80), accountId: z.uuid(), isSalary: z.boolean().optional() });
const categoryPatch = z.strictObject({ name: z.string().trim().min(2).max(80), accountId: z.uuid(), active: z.boolean().optional() });
const expenseBody = z.strictObject({
  legalEntityId: z.uuid(), categoryId: z.uuid(), amount, currency, spendDate: z.iso.date().optional(), cashAccountId: z.uuid(),
  paidTo: opt(160), description: z.string().trim().min(2).max(500), reference: opt(120),
  staffUserId: z.uuid().optional(), salaryMonth: z.string().regex(/^\d{4}-\d{2}$/).optional(),
}).refine((b) => (b.staffUserId === undefined) === (b.salaryMonth === undefined), { path: ["salaryMonth"], message: "Pick the person and the month" });
const listQuery = z.strictObject({
  legalEntityId: z.uuid(), from: z.iso.date().optional(), to: z.iso.date().optional(),
  status: z.enum(["recorded", "confirmed", "reversed", "discarded"]).optional(),
});
const actionBody = z.strictObject({ version: z.number().int().positive(), action: z.enum(["confirm", "discard", "reverse"]), reason: opt(500) });
const salaryBody = z.strictObject({
  legalEntityId: z.uuid(), userId: z.uuid(), monthlyAmount: z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/), currency,
  validFrom: z.string().regex(/^\d{4}-\d{2}$/).optional(), note: opt(300),
});
const sheetQuery = z.strictObject({ legalEntityId: z.uuid(), month: z.string().regex(/^\d{4}-\d{2}$/) });
const reportQuery = z.strictObject({
  legalEntityId: z.uuid(), period: z.enum(["day", "week", "month", "custom"]).default("day"), date: z.iso.date().optional(),
  from: z.iso.date().optional(), to: z.iso.date().optional(),
});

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

/** Tirana calendar day today (the business runs on Tirana days, not the server's). */
const tiranaToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Tirane" }).format(new Date());
const addDays = (d: string, n: number) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
/** Day: that day. Week: Monday to Sunday containing it. Month: the calendar month containing it. */
export function periodRange(period: "day" | "week" | "month", date: string): { from: string; to: string } {
  if (period === "day") return { from: date, to: date };
  if (period === "week") { const dow = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7; const from = addDays(date, -dow); return { from, to: addDays(from, 6) }; }
  const from = `${date.slice(0, 7)}-01`;
  const next = new Date(`${from}T00:00:00Z`); next.setUTCMonth(next.getUTCMonth() + 1);
  return { from, to: addDays(next.toISOString().slice(0, 10), -1) };
}

const COLS = `x.id, x.number, x.status, x.spend_date::text AS spend_date, x.category_id, c.name AS category, c.is_salary, x.currency, x.amount,
  x.cash_account_id, a.code || ' ' || a.name AS cash_box, x.paid_to, x.description, x.reference, x.staff_user_id, su.display_name AS staff_name,
  to_char(x.salary_month, 'YYYY-MM') AS salary_month, x.reason, x.created_by, cu.display_name AS created_by_name, x.created_at,
  x.confirmed_by, fu.display_name AS confirmed_by_name, x.confirmed_at, x.version`;
const FROM = `expenses x JOIN expense_categories c ON c.id = x.category_id JOIN ledger_accounts a ON a.id = x.cash_account_id
  JOIN users cu ON cu.id = x.created_by LEFT JOIN users fu ON fu.id = x.confirmed_by LEFT JOIN users su ON su.id = x.staff_user_id`;
const toExpense = (r: Row) => ({
  id: r.id, number: r.number, status: r.status, spendDate: r.spend_date, categoryId: r.category_id, category: r.category, isSalary: r.is_salary,
  currency: r.currency, amount: num(r.amount), cashAccountId: r.cash_account_id, cashBox: r.cash_box, paidTo: r.paid_to, description: r.description,
  reference: r.reference, staff: r.staff_user_id ? { id: r.staff_user_id, name: r.staff_name } : null, salaryMonth: r.salary_month, reason: r.reason,
  createdBy: { id: r.created_by, name: r.created_by_name }, createdAt: r.created_at,
  confirmedBy: r.confirmed_by ? { id: r.confirmed_by, name: r.confirmed_by_name } : null, confirmedAt: r.confirmed_at, version: r.version,
});
async function oneExpense(db: PoolClient, id: string) {
  const r = (await db.query(`SELECT ${COLS} FROM ${FROM} WHERE x.id = $1`, [id])).rows[0] as Row | undefined;
  if (!r) throw notFound("Spending");
  return toExpense(r);
}

export function registerSpendingRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  // ── categories
  app.get("/api/v1/spending/categories", async (req) => {
    const ctx = guard(req);
    const q = parse(entityQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      items: (await db.query(
        `SELECT c.id, c.name, c.account_id, a.code || ' ' || a.name AS account, c.is_salary, c.active
           FROM expense_categories c JOIN ledger_accounts a ON a.id = c.account_id WHERE c.legal_entity_id = $1 ORDER BY c.active DESC, c.name`, [q.legalEntityId])).rows
        .map((r: Row) => ({ id: r.id, name: r.name, accountId: r.account_id, account: r.account, isSalary: r.is_salary, active: r.active })),
    }));
  });
  app.post("/api/v1/spending/categories", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(categoryBody, req.body);
    const id = await withActor(deps.appPool, ctx.userId, async (db) =>
      (await db.query("SELECT gb.set_expense_category($1,NULL,$2) AS id", [b.legalEntityId, JSON.stringify(b)])).rows[0].id as string);
    return reply.code(201).send({ id });
  });
  app.patch("/api/v1/spending/categories/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(categoryPatch, req.body);
    await withActor(deps.appPool, ctx.userId, async (db) => {
      const e = (await db.query("SELECT legal_entity_id FROM expense_categories WHERE id = $1", [id])).rows[0] as Row | undefined;
      if (!e) throw notFound("Category");
      await db.query("SELECT gb.set_expense_category($1,$2,$3)", [e.legal_entity_id, id, JSON.stringify(b)]);
    });
    return { id };
  });

  // ── spending
  app.get("/api/v1/spending", async (req) => {
    const ctx = guard(req);
    const q = parse(listQuery, req.query);
    const where = ["x.legal_entity_id = $1"];
    const args: unknown[] = [q.legalEntityId];
    if (q.from) { args.push(q.from); where.push(`x.spend_date >= $${args.length}`); }
    if (q.to) { args.push(q.to); where.push(`x.spend_date <= $${args.length}`); }
    if (q.status) { args.push(q.status); where.push(`x.status = $${args.length}`); }
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      items: (await db.query(`SELECT ${COLS} FROM ${FROM} WHERE ${where.join(" AND ")} ORDER BY x.spend_date DESC, x.created_at DESC LIMIT 300`, args)).rows.map(toExpense),
    }));
  });
  app.post("/api/v1/spending", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(expenseBody, req.body);
    const key = requireIdemKey(req.headers["idempotency-key"]);
    const out = await withActor(deps.appPool, ctx.userId, (db) =>
      idempotent(db, ctx.userId, "POST /spending", key, sha256Hex(JSON.stringify(b)), async () => {
        const body = { ...b, salaryMonth: b.salaryMonth ? `${b.salaryMonth}-01` : undefined };
        const id = (await db.query("SELECT gb.record_expense($1,$2) AS id", [b.legalEntityId, JSON.stringify(body)])).rows[0].id as string;
        return { status: 201, body: await oneExpense(db, id) };
      }));
    if (out.replayed) reply.header("Idempotency-Replayed", "true");
    return reply.code(out.status).send(out.body);
  });
  app.post("/api/v1/spending/:id/action", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(actionBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.expense_action($1,$2,$3,$4)", [id, b.version, b.action, b.reason ?? null]).catch(versionConflict);
      return oneExpense(db, id);
    });
  });

  // ── salaries (owner sets; owner or salary:view sees the sheet)
  app.get("/api/v1/salaries", async (req) => {
    const ctx = guard(req);
    const q = parse(sheetQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      month: q.month,
      items: (await db.query("SELECT * FROM gb.salary_sheet($1,$2)", [q.legalEntityId, `${q.month}-01`])).rows.map((r: Row) => ({
        userId: r.user_id, name: r.name, monthlyAmount: num(r.monthly_amount), currency: r.currency, paid: num(r.paid), pending: num(r.pending), remaining: num(r.remaining),
      })),
      staff: ctx.isOwner ? (await db.query("SELECT id, name FROM gb.reassign_options(NULL) WHERE kind = 'user' ORDER BY name")).rows : [],
    }));
  });
  app.post("/api/v1/salaries", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(salaryBody, req.body);
    const id = await withActor(deps.appPool, ctx.userId, async (db) =>
      (await db.query("SELECT gb.set_staff_salary($1,$2,$3) AS id", [b.legalEntityId, b.userId,
        JSON.stringify({ ...b, validFrom: b.validFrom ? `${b.validFrom}-01` : undefined })])).rows[0].id as string);
    return reply.code(201).send({ id });
  });

  // ── report
  app.get("/api/v1/reports/summary", async (req) => {
    const ctx = guard(req);
    const q = parse(reportQuery, req.query);
    let range: { from: string; to: string };
    if (q.period === "custom") {
      if (!q.from || !q.to) throw new HttpError(422, "validation.failed", "Pick both dates.", { fields: { from: "Required", to: "Required" } });
      range = { from: q.from, to: q.to };
    } else range = periodRange(q.period, q.date ?? tiranaToday());
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      period: q.period, ...((await db.query("SELECT gb.report_summary($1,$2,$3) AS r", [q.legalEntityId, range.from, range.to])).rows[0].r as object),
    }));
  });
}
