"use client";
import { useCallback, useEffect, useId, useState } from "react";
import { Alert, Card, EmptyState, Field, Input, Skeleton } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { money } from "@/lib/prices";
import { thisMonth, tiranaToday } from "@/lib/spending";
import type { PeopleReport } from "@/lib/payroll";
import { DateInput } from "@/components/date-input";

// Per person and per department: sale value, money collected, commissions and what is left of the collected money after them.
// It is not a profit: supplier costs are not held on requests. Currencies are never added together.
export function ReportTab({ entityId }: { entityId: string }) {
  const { t } = useI18n();
  const uid = useId();
  const [from, setFrom] = useState(`${thisMonth()}-01`);
  const [to, setTo] = useState(tiranaToday());
  const [data, setData] = useState<PeopleReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try { setData(await api<PeopleReport>(`/api/v1/finance/people-report?legalEntityId=${entityId}&from=${from}&to=${to}`)); }
    catch (e) { setError(errorMessage(t, e)); setData({ from, to, people: [], departments: [], note: "" }); }
  }, [entityId, from, to, t]);
  useEffect(() => { void load(); }, [load]);

  const head = (first: string) => (
    <thead><tr className="text-xs text-slate-600">
      <th className="px-4 py-2 text-start font-medium">{first}</th><th className="px-4 py-2 text-end font-medium">{t.pay.rpOrders}</th>
      <th className="px-4 py-2 text-end font-medium">{t.pay.rpSale}</th><th className="px-4 py-2 text-end font-medium">{t.pay.rpCollected}</th>
      <th className="px-4 py-2 text-end font-medium">{t.pay.rpCommissions}</th><th className="px-4 py-2 text-end font-medium">{t.pay.rpLess}</th>
    </tr></thead>
  );
  const cells = (r: { currency: string; orders: number; saleTotal: string; collected: string; commissions: string; collectedLessCommissions: string }) => (<>
    <td className="px-4 py-2 text-end">{r.orders}</td>
    <td className="px-4 py-2 text-end" dir="ltr">{money(r.saleTotal, r.currency)}</td>
    <td className="px-4 py-2 text-end" dir="ltr">{money(r.collected, r.currency)}</td>
    <td className="px-4 py-2 text-end" dir="ltr">{money(r.commissions, r.currency)}</td>
    <td className="px-4 py-2 text-end font-medium" dir="ltr">{money(r.collectedLessCommissions, r.currency)}</td>
  </>);

  return (
    <div className="space-y-4">
      {error && <Alert tone="danger">{error}</Alert>}
      <Card>
        <div className="flex flex-wrap items-end gap-3 border-b border-slate-100 p-4">
          <Field label={t.pay.rpFrom} htmlFor={`${uid}-f`}><DateInput id={`${uid}-f`} value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
          <Field label={t.pay.rpTo} htmlFor={`${uid}-t`}><DateInput id={`${uid}-t`} value={to} onChange={(e) => setTo(e.target.value)} /></Field>
        </div>
        <p className="px-4 pt-3 text-sm text-slate-600" data-testid="report-note">{t.pay.rpNote}</p>
        {data === null ? <div className="space-y-3 p-4" role="status" aria-label={t.common.loading}>{[0, 1].map((i) => <Skeleton key={i} className="h-10" />)}</div>
          : data.people.length === 0 ? <EmptyState title={t.pay.rpNone} body={t.pay.rpNoneBody} />
          : (<>
            <h2 className="px-4 pt-4 text-base font-semibold text-navy-900">{t.pay.rpEmployees}</h2>
            <div className="overflow-x-auto"><table className="w-full text-sm" data-testid="people-report">
              {head(t.pay.person)}
              <tbody className="divide-y divide-slate-100">
                {data.people.map((r) => (
                  <tr key={`${r.userId}-${r.currency}`} data-testid="people-row">
                    <td className="px-4 py-2 font-medium text-navy-900"><bdi>{r.name}</bdi> <span className="text-xs text-slate-600">· <bdi>{r.department ?? t.pay.rpNoDept}</bdi></span></td>{cells(r)}
                  </tr>
                ))}
              </tbody>
            </table></div>
            <h2 className="px-4 pt-4 text-base font-semibold text-navy-900">{t.pay.rpDepartments}</h2>
            <div className="overflow-x-auto"><table className="w-full text-sm" data-testid="department-report">
              {head(t.pay.rpDepartments)}
              <tbody className="divide-y divide-slate-100">
                {data.departments.map((r) => (
                  <tr key={`${r.departmentId ?? "none"}-${r.currency}`} data-testid="department-row">
                    <td className="px-4 py-2 font-medium text-navy-900"><bdi>{r.department ?? t.pay.rpNoDept}</bdi></td>{cells(r)}
                  </tr>
                ))}
              </tbody>
            </table></div>
          </>)}
      </Card>
    </div>
  );
}
