import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import type { AuthContext } from "./auth";

// Invoices, credit notes, supplier bills, payments and allocations (blueprint §13, tests T37/T38). Every write goes through the
// SECURITY DEFINER functions of migration 0023; posting writes a ledger entry the same database transaction. Amounts travel as
// decimal strings and are never added across currencies.

const idParam = z.strictObject({ id: z.uuid() });
const entityQuery = z.strictObject({ legalEntityId: z.uuid() });
const amount = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, "Use a number with at most 2 decimals").refine((s) => Number(s) > 0, "Enter an amount above 0");
const day = z.iso.date();
const currency = z.string().trim().regex(/^[A-Za-z]{3}$/).transform((s) => s.toUpperCase());
const partyKind = z.enum(["agency", "employer", "candidate", "supplier"]);
const docKind = z.enum(["sales_invoice", "credit_note", "supplier_bill", "supplier_credit"]);
const docLine = z.strictObject({ accountId: z.uuid(), description: z.string().trim().min(2).max(300), amount });
const docLines = z.array(docLine).min(1).max(100);
const version = z.number().int().positive();

const supplierBody = z.strictObject({
  legalEntityId: z.uuid(), name: z.string().trim().min(2).max(160),
  country: z.string().trim().regex(/^[A-Za-z]{2}$/).transform((s) => s.toUpperCase()).optional(), notes: z.string().trim().max(1000).optional(),
});
const settingsBody = z.strictObject({ legalEntityId: z.uuid(), receivableAccountId: z.uuid(), payableAccountId: z.uuid() });
const docBody = z.strictObject({
  legalEntityId: z.uuid(), kind: docKind, partyKind, partyId: z.uuid(), currency, docDate: day, dueDate: day.optional(),
  memo: z.string().trim().min(3).max(500), externalRef: z.string().trim().max(120).optional(), creditFor: z.uuid().optional(), lines: docLines,
});
const docPatch = z.strictObject({
  version, docDate: day.optional(), dueDate: day.optional(), memo: z.string().trim().min(3).max(500).optional(),
  externalRef: z.string().trim().max(120).optional(), lines: docLines.optional(),
});
const docAction = z.strictObject({ version, action: z.enum(["submit", "return", "approve", "post", "discard", "void"]), reason: z.string().trim().max(500).optional() });
const docList = z.strictObject({
  legalEntityId: z.uuid(), side: z.enum(["receivable", "payable"]).optional(), kind: docKind.optional(),
  status: z.enum(["draft", "submitted", "approved", "posted", "voided", "discarded", "open", "unpaid", "overdue"]).optional(),
  partyKind: partyKind.optional(), partyId: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(200).default(100),
});
const fromPriceBody = z.strictObject({ applicationId: z.uuid(), side: z.enum(["sale", "cost"]), accountId: z.uuid().optional(), date: day.optional() });
const paymentBody = z.strictObject({
  legalEntityId: z.uuid(), direction: z.enum(["received", "paid"]), side: z.enum(["receivable", "payable"]), partyKind, partyId: z.uuid(),
  currency, amount, payDate: day, cashAccountId: z.uuid(), reference: z.string().trim().max(120).optional(), memo: z.string().trim().max(500).optional(),
});
const paymentAction = z.strictObject({ version, action: z.enum(["confirm", "discard", "reverse"]), reason: z.string().trim().max(500).optional() });
const paymentList = z.strictObject({
  legalEntityId: z.uuid(), side: z.enum(["receivable", "payable"]).optional(), status: z.enum(["recorded", "confirmed", "reversed", "discarded"]).optional(),
  partyKind: partyKind.optional(), partyId: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(200).default(100),
  // The dashboard's "collected / paid today, this week, this month, this year" numbers open this exact list: confirmed payments of that
  // direction, dated in that period on the Europe/Tirane calendar (weeks run Monday to Sunday).
  direction: z.enum(["received", "paid"]).optional(), period: z.enum(["today", "week", "month", "year"]).optional(),
});
const allocationBody = z.strictObject({ paymentId: z.uuid(), documentId: z.uuid(), amount });
const reverseAllocation = z.strictObject({ reason: z.string().trim().min(3).max(500) });
const summaryQuery = z.strictObject({ legalEntityId: z.uuid(), kind: partyKind, id: z.uuid() });

type Row = Record<string, any>;
const who = (col: string) => `(SELECT display_name FROM users u WHERE u.id = ${col})`;
const DCOLS = `d.id, d.legal_entity_id, d.kind, d.side, d.number, d.status, d.doc_date::text AS doc_date, d.due_date::text AS due_date,
  d.party_kind, d.party_id, gb.finance_party_name(d.party_kind, d.party_id) AS party_name, d.currency, d.memo, d.external_ref,
  d.credit_for, (SELECT c.number FROM finance_documents c WHERE c.id = d.credit_for) AS credit_for_number,
  d.application_id, d.price_agreement_id, d.total::text AS total, gb.finance_doc_open(d.id)::text AS open_amount,
  d.journal_entry_id, d.void_entry_id, d.reason, d.created_at, d.posted_at, d.version,
  ${who("d.created_by")} AS created_by_name, ${who("d.approved_by")} AS approved_by_name, ${who("d.posted_by")} AS posted_by_name`;
const toDoc = (r: Row) => ({
  id: r.id, legalEntityId: r.legal_entity_id, kind: r.kind, side: r.side, number: r.number, status: r.status, docDate: r.doc_date,
  dueDate: r.due_date, party: { kind: r.party_kind, id: r.party_id, name: r.party_name }, currency: r.currency, memo: r.memo,
  externalRef: r.external_ref, creditFor: r.credit_for ? { id: r.credit_for, number: r.credit_for_number } : null,
  applicationId: r.application_id, priceAgreementId: r.price_agreement_id, total: r.total, openAmount: r.open_amount,
  journalEntryId: r.journal_entry_id, voidEntryId: r.void_entry_id, reason: r.reason, createdAt: r.created_at, postedAt: r.posted_at,
  createdByName: r.created_by_name, approvedByName: r.approved_by_name, postedByName: r.posted_by_name, version: r.version,
});
const PCOLS = `p.id, p.legal_entity_id, p.direction, p.side, p.number, p.status, p.pay_date::text AS pay_date, p.party_kind, p.party_id,
  gb.finance_party_name(p.party_kind, p.party_id) AS party_name, p.currency, p.amount::text AS amount, gb.payment_unallocated(p.id)::text AS unallocated,
  p.cash_account_id, (SELECT a.code || ' ' || a.name FROM ledger_accounts a WHERE a.id = p.cash_account_id) AS cash_account_name,
  p.reference, p.memo, p.journal_entry_id, p.reverse_entry_id, p.reason, p.created_at, p.confirmed_at, p.version,
  ${who("p.created_by")} AS created_by_name, ${who("p.confirmed_by")} AS confirmed_by_name`;
const toPayment = (r: Row) => ({
  id: r.id, legalEntityId: r.legal_entity_id, direction: r.direction, side: r.side, number: r.number, status: r.status, payDate: r.pay_date,
  party: { kind: r.party_kind, id: r.party_id, name: r.party_name }, currency: r.currency, amount: r.amount, unallocated: r.unallocated,
  cashAccount: { id: r.cash_account_id, name: r.cash_account_name }, reference: r.reference, memo: r.memo,
  journalEntryId: r.journal_entry_id, reverseEntryId: r.reverse_entry_id, reason: r.reason, createdAt: r.created_at, confirmedAt: r.confirmed_at,
  createdByName: r.created_by_name, confirmedByName: r.confirmed_by_name, version: r.version,
});
const ACOLS = `a.id, a.payment_id, p.number AS payment_number, a.document_id, d.number AS document_number, d.kind AS document_kind,
  a.amount::text AS amount, d.currency, a.status, a.created_at, a.reversed_at, a.reason, ${who("a.created_by")} AS created_by_name`;
const toAlloc = (r: Row) => ({
  id: r.id, paymentId: r.payment_id, paymentNumber: r.payment_number, documentId: r.document_id, documentNumber: r.document_number,
  documentKind: r.document_kind, amount: r.amount, currency: r.currency, status: r.status, createdAt: r.created_at, reversedAt: r.reversed_at,
  reason: r.reason, createdByName: r.created_by_name,
});

const versionConflict = (e: any): never => {
  if (e?.code === "P0001" && e.hint === "conflict.version") {
    throw new HttpError(409, "conflict.version", "This record was changed by someone else.", { currentVersion: Number(e.detail) });
  }
  throw e;
};

export function registerFinanceRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  const allocs = async (db: any, col: "a.payment_id" | "a.document_id", id: string) =>
    (await db.query(`SELECT ${ACOLS} FROM payment_allocations a JOIN payments p ON p.id = a.payment_id JOIN finance_documents d ON d.id = a.document_id
      WHERE ${col} = $1 ORDER BY a.created_at`, [id])).rows.map(toAlloc);
  const doc = async (db: any, id: string) => {
    const row = (await db.query(`SELECT ${DCOLS} FROM finance_documents d WHERE d.id = $1`, [id])).rows[0];
    if (!row) throw notFound("Document");
    const lines = (await db.query(`SELECT l.id, l.line_no, l.account_id, a.code, a.name, l.description, l.amount::text AS amount
      FROM finance_document_lines l JOIN ledger_accounts a ON a.id = l.account_id WHERE l.document_id = $1 ORDER BY l.line_no`, [id])).rows;
    const credits = (await db.query(`SELECT d.id, d.number, d.status, d.total::text AS total FROM finance_documents d
      WHERE d.credit_for = $1 AND d.status NOT IN ('discarded') ORDER BY d.created_at`, [id])).rows;
    return {
      ...toDoc(row),
      lines: lines.map((l: Row) => ({ id: l.id, lineNo: l.line_no, account: { id: l.account_id, code: l.code, name: l.name }, description: l.description, amount: l.amount })),
      credits: credits.map((c: Row) => ({ id: c.id, number: c.number, status: c.status, total: c.total })),
      allocations: await allocs(db, "a.document_id", id),
    };
  };
  const payment = async (db: any, id: string) => {
    const row = (await db.query(`SELECT ${PCOLS} FROM payments p WHERE p.id = $1`, [id])).rows[0];
    if (!row) throw notFound("Payment");
    return { ...toPayment(row), allocations: await allocs(db, "a.payment_id", id) };
  };

  // ── suppliers
  app.get("/api/v1/finance/suppliers", async (req) => {
    const ctx = guard(req);
    const q = parse(entityQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      items: (await db.query("SELECT id, name, country, notes, active FROM suppliers WHERE legal_entity_id = $1 ORDER BY name", [q.legalEntityId])).rows,
    }));
  });
  app.post("/api/v1/finance/suppliers", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(supplierBody, req.body);
    const created = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.create_supplier($1,$2,$3,$4) AS id", [b.legalEntityId, b.name, b.country ?? null, b.notes ?? null])).rows[0].id;
      return (await db.query("SELECT id, name, country, notes, active FROM suppliers WHERE id = $1", [id])).rows[0];
    });
    return reply.code(201).send(created);
  });

  // ── control accounts
  const settings = async (db: any, entity: string) => {
    const r = (await db.query(`SELECT s.receivable_account_id, s.payable_account_id, s.updated_at,
        (SELECT a.code || ' ' || a.name FROM ledger_accounts a WHERE a.id = s.receivable_account_id) AS receivable_name,
        (SELECT a.code || ' ' || a.name FROM ledger_accounts a WHERE a.id = s.payable_account_id) AS payable_name
      FROM ledger_settings s WHERE s.legal_entity_id = $1`, [entity])).rows[0];
    return r
      ? { receivableAccount: { id: r.receivable_account_id, name: r.receivable_name }, payableAccount: { id: r.payable_account_id, name: r.payable_name }, updatedAt: r.updated_at }
      : null;
  };
  app.get("/api/v1/finance/settings", async (req) => {
    const ctx = guard(req);
    const q = parse(entityQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => ({ settings: await settings(db, q.legalEntityId) }));
  });
  app.put("/api/v1/finance/settings", async (req) => {
    const ctx = guard(req);
    const b = parse(settingsBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_ledger_settings($1,$2,$3)", [b.legalEntityId, b.receivableAccountId, b.payableAccountId]);
      return { settings: await settings(db, b.legalEntityId) };
    });
  });

  // ── documents
  app.get("/api/v1/finance/documents", async (req) => {
    const ctx = guard(req);
    const q = parse(docList, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const params: unknown[] = [q.legalEntityId];
      let w = "d.legal_entity_id = $1";
      const add = (sql: string, v: unknown) => { params.push(v); w += ` AND ${sql.replace("?", `$${params.length}`)}`; };
      if (q.side) add("d.side = ?", q.side);
      if (q.kind) add("d.kind = ?", q.kind);
      if (q.partyKind) add("d.party_kind = ?", q.partyKind);
      if (q.partyId) add("d.party_id = ?", q.partyId);
      if (q.status === "open") w += " AND d.status IN ('draft','submitted','approved')";
      else if (q.status === "unpaid") w += " AND d.status = 'posted' AND d.credit_for IS NULL AND gb.finance_doc_open(d.id) > 0";
      else if (q.status === "overdue") w += " AND d.status = 'posted' AND d.credit_for IS NULL AND d.kind IN ('sales_invoice','supplier_bill') AND d.due_date < (now() AT TIME ZONE 'Europe/Tirane')::date AND gb.finance_doc_open(d.id) > 0";
      else if (q.status) add("d.status = ?", q.status);
      else w += " AND d.status <> 'discarded'";
      params.push(q.limit);
      const rows = (await db.query(`SELECT ${DCOLS} FROM finance_documents d WHERE ${w}
        ORDER BY d.doc_date DESC, d.number DESC NULLS FIRST, d.created_at DESC LIMIT $${params.length}`, params)).rows;
      return { items: rows.map(toDoc) };
    });
  });
  app.post("/api/v1/finance/documents", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(docBody, req.body);
    const created = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.create_finance_document($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) AS id",
        [b.legalEntityId, b.kind, b.partyKind, b.partyId, b.currency, b.docDate, b.dueDate ?? null, b.memo, b.externalRef ?? null,
          b.creditFor ?? null, JSON.stringify(b.lines)])).rows[0].id;
      return await doc(db, id);
    });
    return reply.code(201).send(created);
  });
  app.post("/api/v1/finance/documents/from-price", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(fromPriceBody, req.body);
    const created = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.draft_from_price($1,$2,$3,$4) AS id", [b.applicationId, b.side, b.accountId ?? null, b.date ?? null])).rows[0].id;
      return await doc(db, id);
    });
    return reply.code(201).send(created);
  });
  app.get("/api/v1/finance/documents/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, (db) => doc(db, id));
  });
  app.patch("/api/v1/finance/documents/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(docPatch, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.update_finance_document($1,$2,$3,$4,$5,$6,$7::jsonb)",
        [id, b.version, b.docDate ?? null, b.dueDate ?? null, b.memo ?? null, b.externalRef ?? null, b.lines ? JSON.stringify(b.lines) : null]).catch(versionConflict);
      return await doc(db, id);
    });
  });
  app.post("/api/v1/finance/documents/:id/action", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(docAction, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.finance_document_action($1,$2,$3,$4)", [id, b.version, b.action, b.reason ?? null]).catch(versionConflict);
      return await doc(db, id);
    });
  });

  // ── payments
  app.get("/api/v1/finance/payments", async (req) => {
    const ctx = guard(req);
    const q = parse(paymentList, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const params: unknown[] = [q.legalEntityId];
      let w = "p.legal_entity_id = $1";
      const add = (sql: string, v: unknown) => { params.push(v); w += ` AND ${sql.replace("?", `$${params.length}`)}`; };
      if (q.side) add("p.side = ?", q.side);
      if (q.partyKind) add("p.party_kind = ?", q.partyKind);
      if (q.partyId) add("p.party_id = ?", q.partyId);
      if (q.direction) add("p.direction = ?", q.direction);
      if (q.period) {
        const from = { today: "t.today", week: "date_trunc('week', t.today)::date", month: "date_trunc('month', t.today)::date", year: "date_trunc('year', t.today)::date" }[q.period];
        w += ` AND p.status = 'confirmed' AND p.pay_date >= (SELECT ${from} FROM (SELECT (now() AT TIME ZONE 'Europe/Tirane')::date AS today) t) AND p.pay_date <= (now() AT TIME ZONE 'Europe/Tirane')::date`;
      } else if (q.status) add("p.status = ?", q.status);
      else w += " AND p.status <> 'discarded'";
      params.push(q.limit);
      const rows = (await db.query(`SELECT ${PCOLS} FROM payments p WHERE ${w}
        ORDER BY p.pay_date DESC, p.number DESC NULLS FIRST, p.created_at DESC LIMIT $${params.length}`, params)).rows;
      return { items: rows.map(toPayment) };
    });
  });
  app.post("/api/v1/finance/payments", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(paymentBody, req.body);
    const created = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.record_payment($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS id",
        [b.legalEntityId, b.direction, b.side, b.partyKind, b.partyId, b.currency, b.amount, b.payDate, b.cashAccountId,
          b.reference ?? null, b.memo ?? null])).rows[0].id;
      return await payment(db, id);
    });
    return reply.code(201).send(created);
  });
  app.get("/api/v1/finance/payments/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, (db) => payment(db, id));
  });
  app.post("/api/v1/finance/payments/:id/action", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(paymentAction, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.payment_action($1,$2,$3,$4)", [id, b.version, b.action, b.reason ?? null]).catch(versionConflict);
      return await payment(db, id);
    });
  });

  // ── allocations
  app.post("/api/v1/finance/allocations", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(allocationBody, req.body);
    const created = await withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.allocate_payment($1,$2,$3)", [b.paymentId, b.documentId, b.amount]);
      return { payment: await payment(db, b.paymentId), document: await doc(db, b.documentId) };
    });
    return reply.code(201).send(created);
  });
  app.post("/api/v1/finance/allocations/:id/reverse", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(reverseAllocation, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const r = (await db.query("SELECT payment_id, document_id FROM payment_allocations WHERE id = $1", [id])).rows[0];
      if (!r) throw notFound("Allocation");
      await db.query("SELECT gb.reverse_allocation($1,$2)", [id, b.reason]);
      return { payment: await payment(db, r.payment_id), document: await doc(db, r.document_id) };
    });
  });

  // ── party statement
  app.get("/api/v1/finance/party-summary", async (req) => {
    const ctx = guard(req);
    const q = parse(summaryQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      items: (await db.query(`SELECT side, currency, documents::text, credits::text, received::text, paid::text, open_documents::text,
          unallocated::text, balance::text FROM gb.finance_party_summary($1,$2,$3)`, [q.legalEntityId, q.kind, q.id])).rows
        .map((r: Row) => ({ side: r.side, currency: r.currency, documents: r.documents, credits: r.credits, received: r.received, paid: r.paid,
          openDocuments: r.open_documents, unallocated: r.unallocated, balance: r.balance })),
    }));
  });
}
