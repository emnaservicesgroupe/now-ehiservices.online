import type { PoolClient } from "pg";

type Db = Pick<PoolClient, "query">;
type Row = Record<string, any>;

/** One amount in one currency. Amounts stay strings with two decimals (never floats) and are never added across currencies. */
export type Money = { currency: string; amount: string; count: number };

export type FinanceSummary = {
  visible: boolean;
  asOf: string;          // the Europe/Tirane calendar day the periods were cut on
  weekStart: string;     // Monday
  collected: { today: Money[]; week: Money[]; month: Money[]; year: Money[] };
  paidOut: { today: Money[]; week: Money[]; month: Money[]; year: Money[] };
  owedToUs: Money[];     // open sales invoices, per currency
  owedByUs: Money[];     // open supplier bills, per currency
  overdueToUs: Money[];
  overdueByUs: Money[];
};

const PERIODS = ["today", "week", "month", "year"] as const;
const emptyPeriods = () => ({ today: [], week: [], month: [], year: [] }) as FinanceSummary["collected"];

/**
 * The dashboard's money block, worked out from the posted ledger documents and confirmed payments the signed-in person is allowed
 * to see. A person without the ledger permission for any company gets `visible: false` and no numbers at all, so a staff member
 * who may not see accounting never learns even a total from the dashboard. Dates are cut on the Europe/Tirane calendar day with
 * weeks running Monday to Sunday, as the spec requires.
 */
export async function financeSummary(db: Db, entityIds: string[]): Promise<FinanceSummary> {
  const allowed: string[] = [];
  for (const e of entityIds) if ((await db.query("SELECT gb.ledger_can('ledger:view', $1) AS ok", [e])).rows[0].ok) allowed.push(e);
  const days = (await db.query(`SELECT today::text AS today, date_trunc('week', today)::date::text AS week FROM (SELECT (now() AT TIME ZONE 'Europe/Tirane')::date AS today) t`)).rows[0];
  const empty: FinanceSummary = { visible: false, asOf: days.today, weekStart: days.week, collected: emptyPeriods(), paidOut: emptyPeriods(), owedToUs: [], owedByUs: [], overdueToUs: [], overdueByUs: [] };
  if (!allowed.length) return empty;

  const money = (rows: Row[]): Money[] => rows.map((r) => ({ currency: r.currency, amount: r.amount, count: Number(r.n) })).sort((a, b) => a.currency.localeCompare(b.currency));

  const open = async (kind: string, overdueOnly: boolean) => money((await db.query(
    `WITH t AS (SELECT (now() AT TIME ZONE 'Europe/Tirane')::date AS today)
     SELECT d.currency, sum(gb.finance_doc_open(d.id))::numeric(14,2)::text AS amount, count(*) AS n
       FROM finance_documents d, t
      WHERE d.legal_entity_id = ANY($1::uuid[]) AND d.status = 'posted' AND d.credit_for IS NULL AND d.kind = $2
        AND gb.finance_doc_open(d.id) > 0 AND (NOT $3::boolean OR (d.due_date IS NOT NULL AND d.due_date < t.today))
      GROUP BY d.currency`, [allowed, kind, overdueOnly])).rows);

  const moved = async (direction: "received" | "paid") => {
    const out = emptyPeriods();
    // Summed by the database in exact decimal arithmetic, one set of totals per currency, never across currencies.
    const r = (await db.query(
      `WITH t AS (SELECT (now() AT TIME ZONE 'Europe/Tirane')::date AS today)
       SELECT p.currency,
              (sum(p.amount) FILTER (WHERE p.pay_date = t.today))::text AS a_today,                                    count(*) FILTER (WHERE p.pay_date = t.today) AS n_today,
              (sum(p.amount) FILTER (WHERE p.pay_date >= date_trunc('week', t.today)::date))::text AS a_week,          count(*) FILTER (WHERE p.pay_date >= date_trunc('week', t.today)::date) AS n_week,
              (sum(p.amount) FILTER (WHERE p.pay_date >= date_trunc('month', t.today)::date))::text AS a_month,        count(*) FILTER (WHERE p.pay_date >= date_trunc('month', t.today)::date) AS n_month,
              sum(p.amount)::text AS a_year,                                                                            count(*) AS n_year
         FROM payments p, t
        WHERE p.legal_entity_id = ANY($1::uuid[]) AND p.direction = $2 AND p.status = 'confirmed'
          AND p.pay_date >= date_trunc('year', t.today)::date AND p.pay_date <= t.today
        GROUP BY p.currency ORDER BY p.currency`, [allowed, direction])).rows;
    for (const period of PERIODS) {
      out[period] = r.filter((x) => x[`a_${period}`] !== null).map((x) => ({ currency: x.currency, amount: x[`a_${period}`], count: Number(x[`n_${period}`]) }));
    }
    return out;
  };

  return {
    visible: true, asOf: days.today, weekStart: days.week,
    collected: await moved("received"), paidOut: await moved("paid"),
    owedToUs: await open("sales_invoice", false), owedByUs: await open("supplier_bill", false),
    overdueToUs: await open("sales_invoice", true), overdueByUs: await open("supplier_bill", true),
  };
}
