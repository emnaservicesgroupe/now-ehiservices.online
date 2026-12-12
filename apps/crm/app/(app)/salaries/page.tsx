"use client";
import { patch } from "@/lib/patch";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import Link from "next/link";
import { Alert, Button, Card, EmptyState, Field, Input, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { money } from "@/lib/prices";
import { thisMonth, type SalarySheet } from "@/lib/spending";
import { DateInput } from "@/components/date-input";

// Staff salaries (item 6). The owner sets each person's monthly salary; the sheet shows, per month, what is
// due, what was paid (confirmed salary spending) and what is waiting. Paying is a salary spending line.
export default function SalariesPage() {
  const { t } = useI18n();
  const { state } = useAuth();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const uid = useId();
  const [entityId, setEntityId] = useState("");
  const [month, setMonth] = useState(thisMonth());
  const [sheet, setSheet] = useState<SalarySheet | null>(null);
  const [staff, setStaff] = useState<{ id: string; name: string }[]>([]);
  const [form, setForm] = useState({ userId: "", monthlyAmount: "", currency: "EUR", validFrom: thisMonth(), note: "" });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => { api<{ items: { id: string }[] }>("/api/v1/reference/entities").then((r) => setEntityId(r.items[0]?.id ?? "")).catch((e) => setError(errorMessage(t, e))); }, [t]);
  const load = useCallback(async () => {
    if (!entityId) return;
    try {
      const s = await api<SalarySheet>(`/api/v1/salaries?legalEntityId=${entityId}&month=${month}`);
      setSheet(s);
      if (s.staff.length) { setStaff(s.staff); setForm((f) => (f.userId ? f : { ...f, userId: s.staff[0]?.id ?? "" })); }
    } catch (e) { setError(errorMessage(t, e)); setSheet({ month, items: [], staff: [] }); }
  }, [entityId, month, t]);
  useEffect(() => { void load(); }, [load]);

  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null); setErrors({}); setOk(null);
    try {
      await api("/api/v1/salaries", { method: "POST", body: { legalEntityId: entityId, userId: form.userId, monthlyAmount: form.monthlyAmount.trim(), currency: form.currency.trim(), validFrom: form.validFrom, ...(form.note.trim() ? { note: form.note.trim() } : {}) } });
      setOk(t.sa.saved); setForm(patch({ monthlyAmount: "", note: "" })); await load();
    } catch (err) { setError(errorMessage(t, err)); setErrors(fieldErrors(err)); } finally { setBusy(false); }
  }

  return (
    <div className="space-y-4">
      <div><h1 className="text-2xl font-semibold text-navy-900">{t.sa.title}</h1><p className="mt-1 max-w-3xl text-sm text-slate-600">{t.sa.subtitle}</p></div>
      {error && <Alert tone="danger">{error}</Alert>}
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}

      {isOwner && staff.length > 0 && (
        <Card className="p-4 sm:p-6">
          <h2 className="text-base font-semibold text-navy-900">{t.sa.set}</h2>
          <p className="mt-1 text-sm text-slate-600">{t.sa.setHint}</p>
          <form className="mt-3 grid gap-3 sm:grid-cols-5" onSubmit={save} noValidate aria-label={t.sa.set}>
            <Field label={t.sa.person} htmlFor={`${uid}-u`}><Select id={`${uid}-u`} value={form.userId} onChange={(e) => setForm(patch({ userId: e.target.value }))}>{staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
            <Field label={t.sa.monthly} htmlFor={`${uid}-a`} error={errors["monthlyAmount"]}><Input id={`${uid}-a`} dir="ltr" inputMode="decimal" value={form.monthlyAmount} onChange={(e) => setForm(patch({ monthlyAmount: e.target.value }))} /></Field>
            <Field label={t.sp.currency} htmlFor={`${uid}-c`} error={errors["currency"]}><Input id={`${uid}-c`} dir="ltr" maxLength={3} value={form.currency} onChange={(e) => setForm(patch({ currency: e.target.value }))} /></Field>
            <Field label={t.sa.from} htmlFor={`${uid}-f`}><DateInput id={`${uid}-f`} mode="month" value={form.validFrom} onChange={(e) => setForm(patch({ validFrom: e.target.value }))} /></Field>
            <div className="flex items-end"><Button type="submit" loading={busy} disabled={!form.userId || !form.monthlyAmount.trim()}>{t.sa.save}</Button></div>
          </form>
        </Card>
      )}

      <Card>
        <div className="flex flex-wrap items-end justify-between gap-3 border-b border-slate-100 p-4">
          <Field label={t.sp.month} htmlFor={`${uid}-m`}><DateInput id={`${uid}-m`} mode="month" value={month} onChange={(e) => setMonth(e.target.value || thisMonth())} /></Field>
          {isOwner && <Link href="/spending" className="text-sm font-medium text-navy-700 underline">{t.sa.payHint}</Link>}
        </div>
        {sheet === null ? <div className="space-y-3 p-4" role="status" aria-label={t.common.loading}>{[0, 1].map((i) => <Skeleton key={i} className="h-10" />)}</div>
          : sheet.items.length === 0 ? <EmptyState title={t.sa.none} body={t.sa.noneBody} />
          : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm" data-testid="salary-sheet">
                <thead><tr className="text-start text-xs text-slate-600">
                  <th className="px-4 py-2 text-start font-medium">{t.sa.person}</th><th className="px-4 py-2 text-end font-medium">{t.sa.monthly}</th>
                  <th className="px-4 py-2 text-end font-medium">{t.sa.paid}</th><th className="px-4 py-2 text-end font-medium">{t.sa.pending}</th>
                  <th className="px-4 py-2 text-end font-medium">{t.sa.remaining}</th>
                </tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {sheet.items.map((r) => (
                    <tr key={r.userId} data-testid="salary-row">
                      <td className="px-4 py-2 font-medium text-navy-900"><bdi>{r.name}</bdi></td>
                      <td className="px-4 py-2 text-end" dir="ltr">{money(r.monthlyAmount, r.currency)}</td>
                      <td className="px-4 py-2 text-end" dir="ltr">{money(r.paid, r.currency)}</td>
                      <td className="px-4 py-2 text-end" dir="ltr">{Number(r.pending) > 0 ? money(r.pending, r.currency) : "—"}</td>
                      <td className="px-4 py-2 text-end" data-testid="salary-remaining">{Number(r.remaining) <= 0 ? <StatusChip tone="success">{t.sa.paidInFull}</StatusChip> : <span dir="ltr">{money(r.remaining, r.currency)}</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </Card>
    </div>
  );
}
