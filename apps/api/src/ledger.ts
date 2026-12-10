import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import type { AuthContext } from "./auth";

// The double-entry ledger core (blueprint §13). Every write goes through the SECURITY DEFINER functions of migration 0020;
// balances are computed from posted lines only. Amounts travel as decimal strings.

const idParam = z.strictObject({ id: z.uuid() });
const entityQuery = z.strictObject({ legalEntityId: z.uuid() });
const amount = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, "Use a number with at most 2 decimals");
const day = z.iso.date();
const line = z.strictObject({
  accountId: z.uuid(), debit: amount.optional(), credit: amount.optional(),
  currency: z.string().trim().regex(/^[A-Za-z]{3}$/).transform((s) => s.toUpperCase()),
  partyKind: z.enum(["agency", "employer", "candidate"]).optional(), partyId: z.uuid().optional(),
  description: z.string().trim().max(300).optional(),
}).refine((l) => (Number(l.debit ?? 0) > 0) !== (Number(l.credit ?? 0) > 0), { path: ["debit"], message: "Enter a debit or a credit" })
  .refine((l) => !l.partyKind === !l.partyId, { path: ["partyId"], message: "Choose the partner" });
const lines = z.array(line).min(2).max(100);
const entryBody = z.strictObject({ legalEntityId: z.uuid(), entryDate: day, memo: z.string().trim().min(3).max(500), lines });
const entryPatch = z.strictObject({ version: z.number().int().positive(), entryDate: day.optional(), memo: z.string().trim().min(3).max(500).optional(), lines: lines.optional() });
const actionBody = z.strictObject({ version: z.number().int().positive(), action: z.enum(["submit", "return", "approve", "post", "discard"]), reason: z.string().trim().max(500).optional() });
const reverseBody = z.strictObject({ version: z.number().int().positive(), reason: z.string().trim().min(3).max(500), date: day.optional() });
const entryList = z.strictObject({
  legalEntityId: z.uuid(), status: z.enum(["draft", "submitted", "approved", "posted", "reversed", "discarded", "open"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
const accountBody = z.strictObject({ legalEntityId: z.uuid(), code: z.string().trim().regex(/^[0-9A-Za-z.-]{1,20}$/), name: z.string().trim().min(2).max(120), kind: z.enum(["asset", "liability", "equity", "income", "expense"]) });
const activeBody = z.strictObject({ active: z.boolean() });
const periodBody = z.strictObject({ legalEntityId: z.uuid(), startsOn: day, endsOn: day });
const periodStatus = z.strictObject({ version: z.number().int().positive(), status: z.enum(["open", "closed"]), reason: z.string().trim().max(500).optional() });
const balanceQuery = z.strictObject({ legalEntityId: z.uuid(), asOf: day.optional() });
const partyQuery = z.strictObject({ legalEntityId: z.uuid(), kind: z.enum(["agency", "employer", "candidate"]), id: z.uuid() });

type Row = Record<string, any>;
const ECOLS = `e.id, e.legal_entity_id, e.entry_no, e.entry_date::text AS entry_date, e.memo, e.status, e.source_type, e.reversal_of, e.reversed_by,
  e.reason, e.created_at, e.posted_at, e.version,
  (SELECT display_name FROM users u WHERE u.id = e.created_by) AS created_by_name,
  (SELECT display_name FROM users u WHERE u.id = e.approved_by) AS approved_by_name,
  (SELECT display_name FROM users u WHERE u.id = e.posted_by) AS posted_by_name,
  (SELECT jsonb_agg(jsonb_build_object('currency', t.currency, 'debit', t.d::text, 'credit', t.c::text) ORDER BY t.currency)
     FROM (SELECT l.currency, sum(l.debit) d, sum(l.credit) c FROM journal_lines l WHERE l.entry_id = e.id GROUP BY l.currency) t) AS totals,
  gb.journal_unbalanced(e.id) AS unbalanced`;
const toEntry = (r: Row) => ({
  id: r.id, legalEntityId: r.legal_entity_id, entryNo: r.entry_no, entryDate: r.entry_date, memo: r.memo, status: r.status,
  sourceType: r.source_type, reversalOf: r.reversal_of, reversedBy: r.reversed_by, reason: r.reason,
  createdByName: r.created_by_name, approvedByName: r.approved_by_name, postedByName: r.posted_by_name,
  createdAt: r.created_at, postedAt: r.posted_at, totals: r.totals ?? [], unbalancedCurrencies: r.unbalanced ?? [], version: r.version,
});

const versionConflict = (e: any): never => {
  if (e?.code === "P0001" && e.hint === "conflict.version") {
    throw new HttpError(409, "conflict.version", "This record was changed by someone else.", { currentVersion: Number(e.detail) });
  }
  throw e;
};

export function registerLedgerRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  const one = async (db: any, id: string) => {
    const row = (await db.query(`SELECT ${ECOLS} FROM journal_entries e WHERE e.id=$1`, [id])).rows[0];
    if (!row) throw notFound("Entry");
    const ls = (await db.query(`SELECT l.id, l.line_no, l.account_id, a.code, a.name, l.debit::text AS debit, l.credit::text AS credit,
        l.currency, l.party_kind, l.party_id, l.description,
        CASE l.party_kind WHEN 'agency' THEN (SELECT x.name FROM agencies x WHERE x.id = l.party_id)
                          WHEN 'employer' THEN (SELECT x.name FROM employers x WHERE x.id = l.party_id)
                          WHEN 'candidate' THEN (SELECT x.given_names || ' ' || x.family_name FROM candidates x WHERE x.id = l.party_id) END AS party_name
      FROM journal_lines l JOIN ledger_accounts a ON a.id = l.account_id WHERE l.entry_id = $1 ORDER BY l.line_no`, [id])).rows;
    return {
      ...toEntry(row),
      lines: ls.map((l: Row) => ({
        id: l.id, lineNo: l.line_no, account: { id: l.account_id, code: l.code, name: l.name }, debit: l.debit, credit: l.credit,
        currency: l.currency, party: l.party_kind ? { kind: l.party_kind, id: l.party_id, name: l.party_name } : null, description: l.description,
      })),
    };
  };
  const linesJson = (ls: z.infer<typeof lines>) => JSON.stringify(ls);

  // ── accounts
  app.get("/api/v1/ledger/accounts", async (req) => {
    const ctx = guard(req);
    const q = parse(entityQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const rows = (await db.query("SELECT id, code, name, kind, active FROM ledger_accounts WHERE legal_entity_id=$1 ORDER BY code", [q.legalEntityId])).rows;
      return { items: rows };
    });
  });
  app.post("/api/v1/ledger/accounts", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(accountBody, req.body);
    const created = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.create_ledger_account($1,$2,$3,$4) AS id", [b.legalEntityId, b.code, b.name, b.kind])).rows[0].id;
      return (await db.query("SELECT id, code, name, kind, active FROM ledger_accounts WHERE id=$1", [id])).rows[0];
    });
    return reply.code(201).send(created);
  });
  app.post("/api/v1/ledger/accounts/:id/active", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(activeBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_ledger_account_active($1,$2)", [id, b.active]);
      return (await db.query("SELECT id, code, name, kind, active FROM ledger_accounts WHERE id=$1", [id])).rows[0];
    });
  });

  // ── periods
  const PCOLS = "p.id, p.starts_on::text AS starts_on, p.ends_on::text AS ends_on, p.status, p.version";
  const toPeriod = (r: Row) => ({ id: r.id, startsOn: r.starts_on, endsOn: r.ends_on, status: r.status, version: r.version });
  app.get("/api/v1/ledger/periods", async (req) => {
    const ctx = guard(req);
    const q = parse(entityQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      items: (await db.query(`SELECT ${PCOLS} FROM ledger_periods p WHERE p.legal_entity_id=$1 ORDER BY p.starts_on DESC`, [q.legalEntityId])).rows.map(toPeriod),
    }));
  });
  app.post("/api/v1/ledger/periods", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(periodBody, req.body);
    const created = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.create_ledger_period($1,$2,$3) AS id", [b.legalEntityId, b.startsOn, b.endsOn])).rows[0].id;
      return toPeriod((await db.query(`SELECT ${PCOLS} FROM ledger_periods p WHERE p.id=$1`, [id])).rows[0]);
    });
    return reply.code(201).send(created);
  });
  app.post("/api/v1/ledger/periods/:id/status", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(periodStatus, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_ledger_period_status($1,$2,$3,$4)", [id, b.version, b.status, b.reason ?? null]).catch(versionConflict);
      return toPeriod((await db.query(`SELECT ${PCOLS} FROM ledger_periods p WHERE p.id=$1`, [id])).rows[0]);
    });
  });

  // ── entries
  app.get("/api/v1/ledger/entries", async (req) => {
    const ctx = guard(req);
    const q = parse(entryList, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const params: unknown[] = [q.legalEntityId];
      let w = "e.legal_entity_id = $1";
      if (q.status === "open") w += " AND e.status IN ('draft','submitted','approved')";
      else if (q.status) { params.push(q.status); w += ` AND e.status = $${params.length}`; }
      else w += " AND e.status <> 'discarded'";
      params.push(q.limit);
      const rows = (await db.query(`SELECT ${ECOLS} FROM journal_entries e WHERE ${w}
        ORDER BY e.entry_date DESC, e.entry_no DESC NULLS FIRST, e.created_at DESC LIMIT $${params.length}`, params)).rows;
      return { items: rows.map(toEntry) };
    });
  });
  app.post("/api/v1/ledger/entries", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(entryBody, req.body);
    const created = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.create_journal_entry($1,$2,$3,$4::jsonb) AS id", [b.legalEntityId, b.entryDate, b.memo, linesJson(b.lines)])).rows[0].id;
      return await one(db, id);
    });
    return reply.code(201).send(created);
  });
  app.get("/api/v1/ledger/entries/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, (db) => one(db, id));
  });
  app.patch("/api/v1/ledger/entries/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(entryPatch, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.update_journal_entry($1,$2,$3,$4,$5::jsonb)",
        [id, b.version, b.entryDate ?? null, b.memo ?? null, b.lines ? linesJson(b.lines) : null]).catch(versionConflict);
      return await one(db, id);
    });
  });
  app.post("/api/v1/ledger/entries/:id/action", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(actionBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.journal_action($1,$2,$3,$4)", [id, b.version, b.action, b.reason ?? null]).catch(versionConflict);
      return await one(db, id);
    });
  });
  app.post("/api/v1/ledger/entries/:id/reverse", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(reverseBody, req.body);
    const created = await withActor(deps.appPool, ctx.userId, async (db) => {
      const rid = (await db.query("SELECT gb.reverse_journal_entry($1,$2,$3,$4) AS id", [id, b.version, b.reason, b.date ?? null]).catch(versionConflict)).rows[0].id;
      return await one(db, rid);
    });
    return reply.code(201).send(created);
  });

  // ── balances
  app.get("/api/v1/ledger/trial-balance", async (req) => {
    const ctx = guard(req);
    const q = parse(balanceQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const rows = (await db.query(`SELECT account_id, code, name, kind, currency, debit::text AS debit, credit::text AS credit, balance::text AS balance
        FROM gb.ledger_trial_balance($1, $2::date)`, [q.legalEntityId, q.asOf ?? new Date().toISOString().slice(0, 10)])).rows;
      const totals = (await db.query(`SELECT currency, sum(debit)::text AS debit, sum(credit)::text AS credit
        FROM gb.ledger_trial_balance($1, $2::date) GROUP BY currency ORDER BY currency`, [q.legalEntityId, q.asOf ?? new Date().toISOString().slice(0, 10)])).rows;
      return {
        items: rows.map((r: Row) => ({ account: { id: r.account_id, code: r.code, name: r.name, kind: r.kind }, currency: r.currency, debit: r.debit, credit: r.credit, balance: r.balance })),
        totals,
      };
    });
  });
  app.get("/api/v1/ledger/party-balance", async (req) => {
    const ctx = guard(req);
    const q = parse(partyQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      items: (await db.query("SELECT currency, debit::text AS debit, credit::text AS credit, balance::text AS balance FROM gb.ledger_party_balance($1,$2,$3)",
        [q.legalEntityId, q.kind, q.id])).rows,
    }));
  });
}
