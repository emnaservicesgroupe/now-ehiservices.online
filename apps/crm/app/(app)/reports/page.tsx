"use client";
import { useCallback, useEffect, useId, useState } from "react";
import { Alert, Button, Card, Field, Input, Skeleton } from "@globe-bridge/ui";
import { Printer } from "lucide-react";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { day, money } from "@/lib/prices";
import { tiranaToday, type Report, type ReportPeriod } from "@/lib/spending";
import { PrintLetterhead } from "@/components/print-sheet";
import { DateInput } from "@/components/date-input";

// Daily / weekly / monthly report (item 6): confirmed money in and out per currency, money still waiting for
// confirmation shown apart, spending per category, per cash box, and the work done.
const PERIODS: ReportPeriod[] = ["day", "week", "month"];

export default function ReportsPage() {
  const { t, locale } = useI18n();
  const uid = useId();
  const [entityId, setEntityId] = useState("");
  const [period, setPeriod] = useState<ReportPeriod>("day");
  const [date, setDate] = useState(tiranaToday());
  const [r, setR] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { api<{ items: { id: string }[] }>("/api/v1/reference/entities").then((x) => setEntityId(x.items[0]?.id ?? "")).catch((e) => setError(errorMessage(t, e))); }, [t]);
  const load = useCallback(async () => {
    if (!entityId) return;
    setR(null); setError(null);
    try { setR(await api<Report>(`/api/v1/reports/summary?legalEntityId=${entityId}&period=${period}&date=${date}`)); }
    catch (e) { setError(errorMessage(t, e)); }
  }, [entityId, period, date, t]);
  useEffect(() => { void load(); }, [load]);

  return (
    <div className="space-y-4">
      <PrintLetterhead />
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold text-navy-900">{t.rp.title}</h1><p className="mt-1 max-w-3xl text-sm text-slate-600">{t.rp.subtitle}</p></div>
        <Button variant="secondary" onClick={() => window.print()} className="print:hidden"><Printer className="size-4" aria-hidden />{t.rp.print}</Button>
      </div>
      <div className="flex flex-wrap items-end gap-3 print:hidden">
        <div role="tablist" aria-label={t.rp.period} className="flex gap-1 rounded-lg bg-slate-100 p-1">
          {PERIODS.map((p) => (
            <button key={p} role="tab" aria-selected={period === p} onClick={() => setPeriod(p)}
              className={`rounded-md px-3 py-1.5 text-sm font-medium ${period === p ? "bg-white text-navy-900 shadow-sm" : "text-slate-600"}`}>{t.rp.periods[p]}</button>
          ))}
        </div>
        <Field label={t.rp.date} htmlFor={`${uid}-d`}><DateInput id={`${uid}-d`} value={date} onChange={(e) => setDate(e.target.value || tiranaToday())} /></Field>
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {!r && !error && <div className="space-y-3" role="status" aria-label={t.common.loading}>{[0, 1, 2].map((i) => <Skeleton key={i} className="h-16" />)}</div>}
      {r && (
        <div className="space-y-4" data-testid="report">
          <p className="text-sm text-slate-600" data-testid="report-range">{r.from === r.to ? day(r.from, locale) : `${day(r.from, locale)} – ${day(r.to, locale)}`}</p>
          {r.totals.length === 0 ? <Card className="p-4 text-sm text-slate-600">{t.rp.noMoney}</Card> : r.totals.map((x) => (
            <div key={x.currency} className="grid gap-3 sm:grid-cols-3" data-testid="report-totals" data-currency={x.currency}>
              <Card className="p-4"><p className="text-xs text-slate-600">{t.rp.moneyIn}</p><p className="text-xl font-semibold text-emerald-800" dir="ltr" data-testid="money-in">{money(x.moneyIn, x.currency)}</p>
                {Number(x.pendingIn) > 0 && <p className="text-xs text-amber-800">{t.rp.waiting}: <span dir="ltr">{money(x.pendingIn, x.currency)}</span></p>}</Card>
              <Card className="p-4"><p className="text-xs text-slate-600">{t.rp.moneyOut}</p><p className="text-xl font-semibold text-red-800" dir="ltr" data-testid="money-out">{money(x.moneyOut, x.currency)}</p>
                {Number(x.pendingOut) > 0 && <p className="text-xs text-amber-800">{t.rp.waiting}: <span dir="ltr">{money(x.pendingOut, x.currency)}</span></p>}</Card>
              <Card className="p-4"><p className="text-xs text-slate-600">{t.rp.net}</p><p className="text-xl font-semibold text-navy-900" dir="ltr" data-testid="money-net">{money(x.net, x.currency)}</p></Card>
            </div>
          ))}
          <div className="grid gap-4 lg:grid-cols-2">
            <Card className="p-4">
              <h2 className="text-base font-semibold text-navy-900">{t.rp.byCategory}</h2>
              {r.byCategory.length === 0 ? <p className="mt-2 text-sm text-slate-600">{t.rp.nothing}</p> : (
                <ul className="mt-2 divide-y divide-slate-100 text-sm" data-testid="report-categories">{r.byCategory.map((c) => (
                  <li key={`${c.category}-${c.currency}`} className="flex justify-between py-1.5"><span>{c.category}</span><span dir="ltr">{money(c.amount, c.currency)}</span></li>))}</ul>
              )}
            </Card>
            <Card className="p-4">
              <h2 className="text-base font-semibold text-navy-900">{t.rp.byCashBox}</h2>
              {r.byCashBox.length === 0 ? <p className="mt-2 text-sm text-slate-600">{t.rp.nothing}</p> : (
                <ul className="mt-2 divide-y divide-slate-100 text-sm">{r.byCashBox.map((c) => (
                  <li key={`${c.cashBox}-${c.currency}`} className="flex flex-wrap justify-between gap-2 py-1.5"><span>{c.cashBox}</span>
                    <span dir="ltr"><span className="text-emerald-800">+{money(c.moneyIn, c.currency)}</span> · <span className="text-red-800">−{money(c.moneyOut, c.currency)}</span></span></li>))}</ul>
              )}
            </Card>
            <Card className="p-4">
              <h2 className="text-base font-semibold text-navy-900">{t.rp.activity}</h2>
              <dl className="mt-2 grid grid-cols-3 gap-2 text-center" data-testid="report-activity">
                <div><dt className="text-xs text-slate-600">{t.rp.newCandidates}</dt><dd className="text-xl font-semibold text-navy-900">{r.activity.newCandidates}</dd></div>
                <div><dt className="text-xs text-slate-600">{t.rp.serviceRequests}</dt><dd className="text-xl font-semibold text-navy-900">{r.activity.serviceRequests}</dd></div>
                <div><dt className="text-xs text-slate-600">{t.rp.travelled}</dt><dd className="text-xl font-semibold text-navy-900">{r.activity.travelled}</dd></div>
              </dl>
            </Card>
            <Card className="p-4">
              <h2 className="text-base font-semibold text-navy-900">{t.rp.byStaff}</h2>
              {r.byStaff.length === 0 ? <p className="mt-2 text-sm text-slate-600">{t.rp.nothing}</p> : (
                <table className="mt-2 w-full text-sm"><thead><tr className="text-xs text-slate-600"><th className="py-1 text-start font-medium">{t.sa.person}</th><th className="py-1 text-end font-medium">{t.rp.candidates}</th><th className="py-1 text-end font-medium">{t.rp.moneyRecorded}</th></tr></thead>
                  <tbody className="divide-y divide-slate-100">{r.byStaff.map((s) => <tr key={s.name}><td className="py-1.5"><bdi>{s.name}</bdi></td><td className="py-1.5 text-end">{s.candidates}</td><td className="py-1.5 text-end">{s.moneyRecorded}</td></tr>)}</tbody></table>
              )}
            </Card>
          </div>
          <p className="text-xs text-slate-500">{t.rp.note}</p>
        </div>
      )}
    </div>
  );
}
