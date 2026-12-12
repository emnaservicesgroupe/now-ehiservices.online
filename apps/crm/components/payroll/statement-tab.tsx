"use client";
import { useCallback, useEffect, useId, useState } from "react";
import Link from "next/link";
import { Alert, Card, EmptyState, Field, Input, Skeleton, StatusChip } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { money } from "@/lib/prices";
import { thisMonth } from "@/lib/spending";
import type { PayrollLine } from "@/lib/payroll";
import { DateInput } from "@/components/date-input";

// The monthly payroll statement: per person and currency, base salary + approved commissions − advance deductions = net payable,
// against the salary spending lines that were actually confirmed. Visible to the owner and to whoever holds salary:view.
export function StatementTab({ entityId, isOwner }: { entityId: string; isOwner: boolean }) {
  const { t } = useI18n();
  const uid = useId();
  const [month, setMonth] = useState(thisMonth());
  const [rows, setRows] = useState<PayrollLine[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try { setRows((await api<{ items: PayrollLine[] }>(`/api/v1/finance/payroll?legalEntityId=${entityId}&month=${month}`)).items); }
    catch (e) { setError(errorMessage(t, e)); setRows([]); }
  }, [entityId, month, t]);
  useEffect(() => { void load(); }, [load]);

  return (
    <Card>
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-slate-100 p-4">
        <Field label={t.pay.month} htmlFor={`${uid}-m`}><DateInput id={`${uid}-m`} mode="month" value={month} onChange={(e) => setMonth(e.target.value || thisMonth())} /></Field>
        {isOwner && <Link href="/spending" className="text-sm font-medium text-navy-700 underline">{t.pay.stPay}</Link>}
      </div>
      <p className="px-4 pt-3 text-sm text-slate-600">{t.pay.stHint}</p>
      {error && <div className="p-4"><Alert tone="danger">{error}</Alert></div>}
      {rows === null ? <div className="space-y-3 p-4" role="status" aria-label={t.common.loading}>{[0, 1].map((i) => <Skeleton key={i} className="h-10" />)}</div>
        : rows.length === 0 ? <EmptyState title={t.pay.stNone} body={t.pay.stNoneBody} />
        : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm" data-testid="payroll-statement">
              <thead><tr className="text-xs text-slate-600">
                <th className="px-4 py-2 text-start font-medium">{t.pay.person}</th><th className="px-4 py-2 text-end font-medium">{t.pay.stBase}</th>
                <th className="px-4 py-2 text-end font-medium">{t.pay.stCommissions}</th><th className="px-4 py-2 text-end font-medium">{t.pay.stDeductions}</th>
                <th className="px-4 py-2 text-end font-medium">{t.pay.stNet}</th><th className="px-4 py-2 text-end font-medium">{t.pay.stPaid}</th>
                <th className="px-4 py-2 text-end font-medium">{t.pay.stPending}</th><th className="px-4 py-2 text-end font-medium">{t.pay.stRemaining}</th>
                <th className="px-4 py-2 text-end font-medium">{t.pay.stAdvanceLeft}</th>
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((r) => {
                  const left = Number(r.remaining);
                  return (
                    <tr key={`${r.userId}-${r.currency}`} data-testid="payroll-row">
                      <td className="px-4 py-2 font-medium text-navy-900"><bdi>{r.name}</bdi></td>
                      <td className="px-4 py-2 text-end" dir="ltr">{money(r.base, r.currency)}</td>
                      <td className="px-4 py-2 text-end" dir="ltr">{money(r.commissions, r.currency)}</td>
                      <td className="px-4 py-2 text-end" dir="ltr">{money(r.deductions, r.currency)}</td>
                      <td className="px-4 py-2 text-end font-medium" dir="ltr" data-testid="payroll-net">{money(r.net, r.currency)}</td>
                      <td className="px-4 py-2 text-end" dir="ltr">{money(r.paid, r.currency)}</td>
                      <td className="px-4 py-2 text-end" dir="ltr">{Number(r.pending) > 0 ? money(r.pending, r.currency) : "—"}</td>
                      <td className="px-4 py-2 text-end" data-testid="payroll-remaining">
                        {left === 0 ? <StatusChip tone="success">{t.sa.paidInFull}</StatusChip>
                          : left < 0 ? <StatusChip tone="credit">{t.pay.stOverpaid}: <span dir="ltr">{money(String(Math.abs(left).toFixed(2)), r.currency)}</span></StatusChip>
                          : <span dir="ltr">{money(r.remaining, r.currency)}</span>}
                      </td>
                      <td className="px-4 py-2 text-end" dir="ltr">{Number(r.advanceBalance) > 0 ? money(r.advanceBalance, r.currency) : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
    </Card>
  );
}
