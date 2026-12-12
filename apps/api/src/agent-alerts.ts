import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { parse } from "./errors";
import type { AuthContext } from "./auth";

/**
 * The monitoring agent's alerts. They are WORKED OUT ON REQUEST from the current records, by fixed rules, under the signed-in person's
 * own row security, so nobody is ever shown an alert about a record they cannot open, and a number can never drift from the data it
 * counts. Nothing here is guessed by a model: a model may explain an alert, it never decides one.
 *
 * Dates are judged on the Europe/Tirane calendar day, the company's working calendar. Money is never added across currencies.
 */
export type AlertKind = "passport_expired" | "passport_expiring" | "application_stalled" | "documents_missing" | "payment_overdue" | "interview_soon";
export type AlertPriority = "high" | "medium" | "low";
export const ALERT_KINDS: AlertKind[] = ["passport_expired", "passport_expiring", "application_stalled", "documents_missing", "payment_overdue", "interview_soon"];

export type Alert = {
  /** Stable across requests (kind + subject + band), so a snooze keeps matching the same alert. */
  key: string;
  kind: AlertKind;
  priority: AlertPriority;
  subject: { type: "candidate" | "application" | "order" | "interview" | "finance_document"; id: string; label: string };
  /** Plain facts the screen turns into a sentence in the reader's language. Never prose, never a computed total across currencies. */
  params: Record<string, string | number | string[]>;
  href: string;
  dueDate: string | null;
};

type Row = Record<string, any>;
type Db = Pick<PoolClient, "query">;

const RANK: Record<AlertPriority, number> = { high: 0, medium: 1, low: 2 };
/** An application in one of these has a next step that belongs to us; finished, refused or paused ones are never "stalled". */
const ACTIVE_STATUSES = ["applied", "waiting_review", "interview_scheduled", "interview_completed", "documents_required", "accepted", "contract_signed", "visa_applied"];

export async function computeAlerts(db: Db, entityIds: string[], limitPerRule = 200): Promise<Alert[]> {
  const out: Alert[] = [];

  // 1. Passports: expired, then the 1, 3, 6 and 7 month warnings from the printed expiry date (never an assumed validity).
  const passports = await db.query(
    `WITH t AS (SELECT (now() AT TIME ZONE 'Europe/Tirane')::date AS today)
     SELECT c.id, c.file_no, c.given_names || ' ' || c.family_name AS name, c.passport_expiry::text AS expiry,
            CASE WHEN c.passport_expiry < t.today THEN 'expired'
                 WHEN c.passport_expiry <= (t.today + interval '1 month')::date THEN '1'
                 WHEN c.passport_expiry <= (t.today + interval '3 months')::date THEN '3'
                 WHEN c.passport_expiry <= (t.today + interval '6 months')::date THEN '6'
                 ELSE '7' END AS band,
            (c.passport_expiry - t.today) AS days_left
       FROM candidates c, t
      WHERE c.archived_at IS NULL AND c.passport_expiry IS NOT NULL
        AND c.passport_expiry <= (t.today + interval '7 months')::date
      ORDER BY c.passport_expiry, c.file_no LIMIT $1`, [limitPerRule]);
  for (const r of passports.rows as Row[]) {
    const expired = r.band === "expired";
    out.push({
      key: `${expired ? "passport_expired" : "passport_expiring"}:${r.id}:${r.band}`,
      kind: expired ? "passport_expired" : "passport_expiring",
      priority: expired || r.band === "1" ? "high" : r.band === "3" ? "medium" : "low",
      subject: { type: "candidate", id: r.id, label: `${r.file_no} · ${r.name}` },
      params: { fileNo: r.file_no, expiry: r.expiry, daysLeft: Number(r.days_left), band: r.band },
      href: `/candidates/${r.id}`, dueDate: r.expiry,
    });
  }

  // 2. Applications that have not moved: 14 days in one step, 30 for a visa that was filed and is still undecided.
  const stalled = await db.query(
    `SELECT a.id, a.status, a.position, a.candidate_id, c.file_no, c.given_names || ' ' || c.family_name AS name, e.name AS employer,
            floor(extract(epoch FROM (now() - a.status_changed_at)) / 86400)::int AS days
       FROM employer_applications a
       JOIN candidates c ON c.id = a.candidate_id
       LEFT JOIN employers e ON e.id = a.employer_id
      WHERE c.archived_at IS NULL AND a.status = ANY($1::text[]) AND a.status_changed_at < now() - interval '14 days'
      ORDER BY a.status_changed_at LIMIT $2`, [ACTIVE_STATUSES, limitPerRule]);
  for (const r of stalled.rows as Row[]) {
    const days = Number(r.days);
    if (r.status === "visa_applied" && days < 30) continue;
    out.push({
      key: `application_stalled:${r.id}:${r.status}`,
      kind: "application_stalled",
      priority: r.status === "visa_applied" ? "high" : days >= 30 ? "medium" : "low",
      subject: { type: "application", id: r.id, label: `${r.file_no} · ${r.name}` },
      params: { fileNo: r.file_no, status: r.status, days, position: r.position, employer: r.employer ?? "" },
      href: `/candidates/${r.candidate_id}`, dueDate: null,
    });
  }

  // 3. Required documents still missing, per service order, for every company the person may see.
  for (const entity of entityIds) {
    const missing = await db.query("SELECT order_id, order_number, candidate_id, file_no, candidate_name, service_name, missing FROM gb.missing_documents_overview($1, NULL)", [entity]);
    for (const r of missing.rows as Row[]) {
      out.push({
        key: `documents_missing:${r.order_id}`,
        kind: "documents_missing",
        priority: (r.missing as string[]).length >= 3 ? "high" : "medium",
        subject: { type: "order", id: r.order_id, label: `${r.file_no} · ${r.candidate_name}` },
        params: { fileNo: r.file_no, service: r.service_name, missing: r.missing as string[], count: (r.missing as string[]).length },
        href: `/candidates/${r.candidate_id}`, dueDate: null,
      });
    }
  }

  // 4. Money that was due and is still open. One alert per document and per currency; amounts are shown as they are, never summed.
  const overdue = await db.query(
    `WITH t AS (SELECT (now() AT TIME ZONE 'Europe/Tirane')::date AS today)
     SELECT d.id, d.number, d.side, d.currency, d.due_date::text AS due, (t.today - d.due_date) AS days_over,
            gb.finance_doc_open(d.id)::text AS open_amount
       FROM finance_documents d, t
      WHERE d.status = 'posted' AND d.credit_for IS NULL AND d.kind IN ('sales_invoice', 'supplier_bill')
        AND d.due_date IS NOT NULL AND d.due_date < t.today AND gb.finance_doc_open(d.id) > 0
      ORDER BY d.due_date, d.number LIMIT $1`, [limitPerRule]);
  for (const r of overdue.rows as Row[]) {
    const days = Number(r.days_over);
    out.push({
      key: `payment_overdue:${r.id}`,
      kind: "payment_overdue",
      priority: days > 30 ? "high" : "medium",
      subject: { type: "finance_document", id: r.id, label: r.number ?? "—" },
      params: { number: r.number ?? "", side: r.side, currency: r.currency, open: r.open_amount, daysOver: days },
      href: `/finance`, dueDate: r.due,
    });
  }

  // 5. Interviews in the next 48 hours that are still proposed or confirmed.
  const interviews = await db.query(
    `SELECT i.id, i.starts_at, i.state, i.timezone, c.id AS candidate_id, c.file_no, c.given_names || ' ' || c.family_name AS name,
            (extract(epoch FROM (i.starts_at - now())) / 3600)::int AS hours_left
       FROM interviews i JOIN candidates c ON c.id = i.candidate_id
      WHERE c.archived_at IS NULL AND i.state IN ('proposed', 'confirmed') AND i.starts_at >= now() AND i.starts_at < now() + interval '48 hours'
      ORDER BY i.starts_at LIMIT $1`, [limitPerRule]);
  for (const r of interviews.rows as Row[]) {
    out.push({
      key: `interview_soon:${r.id}`,
      kind: "interview_soon",
      priority: Number(r.hours_left) < 24 ? "high" : "medium",
      subject: { type: "interview", id: r.id, label: `${r.file_no} · ${r.name}` },
      params: { fileNo: r.file_no, startsAt: new Date(r.starts_at).toISOString(), hoursLeft: Number(r.hours_left), state: r.state, timezone: r.timezone },
      href: `/interviews`, dueDate: new Date(r.starts_at).toISOString().slice(0, 10),
    });
  }

  out.sort((a, b) => RANK[a.priority] - RANK[b.priority] || (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") || a.key.localeCompare(b.key));
  return out;
}

/** What the person has snoozed and not yet seen come back. */
export async function activeSnoozes(db: Db): Promise<Set<string>> {
  const r = await db.query("SELECT alert_key FROM agent_alert_dismissals WHERE until > now()");
  return new Set((r.rows as Row[]).map((x) => x.alert_key));
}

const listQuery = z.strictObject({
  kind: z.enum(ALERT_KINDS as [AlertKind, ...AlertKind[]]).optional(),
  priority: z.enum(["high", "medium", "low"]).optional(),
  includeSnoozed: z.enum(["true", "false"]).default("false"),
});
const snoozeBody = z.strictObject({ key: z.string().trim().min(5).max(200), days: z.number().int().min(1).max(30).default(7) });

export function registerAgentAlertRoutes(app: FastifyInstance, deps: { appPool: Pool; authPool: Pool }, guard: (req: any) => AuthContext) {
  app.get("/api/v1/agent/alerts", async (req, reply) => {
    const ctx = guard(req);
    const q = parse(listQuery, req.query);
    const entityIds = (await deps.authPool.query("SELECT id FROM legal_entities ORDER BY name")).rows.map((e: Row) => e.id as string);
    const { all, snoozed } = await withActor(deps.appPool, ctx.userId, async (db) => ({ all: await computeAlerts(db, entityIds), snoozed: await activeSnoozes(db) }));
    const counts: Record<AlertPriority, number> = { high: 0, medium: 0, low: 0 };
    const shown = all.filter((a) => (q.includeSnoozed === "true" || !snoozed.has(a.key)) && (!q.kind || a.kind === q.kind));
    for (const a of shown) counts[a.priority]++;
    const items = shown.filter((a) => !q.priority || a.priority === q.priority).map((a) => ({ ...a, snoozed: snoozed.has(a.key) }));
    return reply.header("cache-control", "no-store").send({ items, counts, total: shown.length, snoozedCount: all.filter((a) => snoozed.has(a.key)).length });
  });

  app.post("/api/v1/agent/alerts/snooze", async (req) => {
    const ctx = guard(req);
    const b = parse(snoozeBody, req.body);
    await withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query(
        `INSERT INTO agent_alert_dismissals (user_id, alert_key, until) VALUES ($1, $2, now() + ($3 || ' days')::interval)
         ON CONFLICT (user_id, alert_key) DO UPDATE SET until = EXCLUDED.until`, [ctx.userId, b.key, String(b.days)]);
      await db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,'agent.alert_snoozed','user',$1,$2,$3)",
        [ctx.userId, JSON.stringify({ key: b.key, days: b.days }), (req as any).id ?? null]);
    });
    return { ok: true, key: b.key, days: b.days };
  });
}
