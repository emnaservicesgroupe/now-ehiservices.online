"use client";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { Alert, Button, Card, EmptyState, Field, Input, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { patch } from "@/lib/patch";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { money } from "@/lib/prices";
import { thisMonth, tiranaToday } from "@/lib/spending";
import { CURRENCIES, type Advance } from "@/lib/payroll";
import { DateInput } from "@/components/date-input";

type Opt = { id: string; name: string };

// Staff advances. What was lent, what was paid back (by payroll deduction or in cash) and what is still owed. Repayments are a record:
// they are added, never edited, and can never add up to more than the advance. Only the owner records anything.
export function AdvancesTab({ entityId, isOwner }: { entityId: string; isOwner: boolean }) {
  const { t } = useI18n();
  const uid = useId();
  const [items, setItems] = useState<Advance[] | null>(null);
  const [staff, setStaff] = useState<Opt[]>([]);
  const [form, setForm] = useState({ userId: "", amount: "", currency: "EUR", givenOn: tiranaToday(), reason: "" });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<{ id: string; kind: "repay" | "cancel" } | null>(null);
  const [rep, setRep] = useState({ amount: "", method: "payroll", payrollMonth: thisMonth(), note: "" });
  const [reason, setReason] = useState("");

  const load = useCallback(async () => {
    try { setItems((await api<{ items: Advance[] }>(`/api/v1/finance/advances?legalEntityId=${entityId}`)).items); }
    catch (e) { setError(errorMessage(t, e)); setItems([]); }
  }, [entityId, t]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!isOwner) return;
    api<{ staff: Opt[] }>(`/api/v1/salaries?legalEntityId=${entityId}&month=${thisMonth()}`).then((r) => {
      setStaff(r.staff); setForm((f) => (f.userId ? f : { ...f, userId: r.staff[0]?.id ?? "" }));
    }).catch(() => setStaff([]));
  }, [entityId, isOwner]);

  async function give(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null); setErrors({}); setOk(null);
    try {
      await api("/api/v1/finance/advances", { method: "POST", body: {
        legalEntityId: entityId, userId: form.userId, amount: form.amount.trim(), currency: form.currency, givenOn: form.givenOn, reason: form.reason.trim(),
      } });
      setOk(t.pay.adGiven); setForm(patch({ amount: "", reason: "" })); await load();
    } catch (err) { setError(errorMessage(t, err)); setErrors(fieldErrors(err)); } finally { setBusy(false); }
  }
  async function repay(a: Advance) {
    setBusy(true); setError(null); setOk(null);
    try {
      await api(`/api/v1/finance/advances/${a.id}/repay`, { method: "POST", body: {
        amount: rep.amount.trim(), method: rep.method, ...(rep.method === "payroll" ? { payrollMonth: rep.payrollMonth } : {}), ...(rep.note.trim() ? { note: rep.note.trim() } : {}),
      } });
      setOk(t.pay.adRepaid); setOpen(null); setRep((r) => ({ ...r, amount: "", note: "" })); await load();
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }
  async function cancel(a: Advance) {
    setBusy(true); setError(null); setOk(null);
    try {
      await api(`/api/v1/finance/advances/${a.id}/cancel`, { method: "POST", body: { version: a.version, reason: reason.trim() } });
      setOk(t.pay.coChanged); setOpen(null); setReason(""); await load();
    } catch (err) { setError(errorMessage(t, err)); await load(); } finally { setBusy(false); }
  }

  return (
    <div className="space-y-4">
      {error && <Alert tone="danger">{error}</Alert>}
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {isOwner && staff.length > 0 && (
        <Card className="p-4 sm:p-6">
          <h2 className="text-base font-semibold text-navy-900">{t.pay.adNew}</h2>
          <p className="mt-1 text-sm text-slate-600">{t.pay.adLedger}</p>
          <form className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-5" onSubmit={give} noValidate aria-label={t.pay.adNew}>
            <Field label={t.pay.person} htmlFor={`${uid}-u`}><Select id={`${uid}-u`} value={form.userId} onChange={(e) => setForm(patch({ userId: e.target.value }))}>{staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
            <Field label={t.pay.adAmount} htmlFor={`${uid}-a`} error={errors["amount"]}><Input id={`${uid}-a`} dir="ltr" inputMode="decimal" value={form.amount} onChange={(e) => setForm(patch({ amount: e.target.value }))} /></Field>
            <Field label={t.pay.currency} htmlFor={`${uid}-c`}><Select id={`${uid}-c`} value={form.currency} onChange={(e) => setForm(patch({ currency: e.target.value }))}>{CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}</Select></Field>
            <Field label={t.pay.adGivenOn} htmlFor={`${uid}-d`}><DateInput id={`${uid}-d`} value={form.givenOn} onChange={(e) => setForm(patch({ givenOn: e.target.value }))} /></Field>
            <Field label={t.pay.adReason} htmlFor={`${uid}-r`} error={errors["reason"]}><Input id={`${uid}-r`} value={form.reason} maxLength={300} onChange={(e) => setForm(patch({ reason: e.target.value }))} /></Field>
            <div className="flex items-end"><Button type="submit" loading={busy} disabled={!form.userId || !form.amount.trim() || form.reason.trim().length < 3}>{t.pay.adGive}</Button></div>
          </form>
        </Card>
      )}
      <Card>
        {items === null ? <div className="space-y-3 p-4" role="status" aria-label={t.common.loading}>{[0, 1].map((i) => <Skeleton key={i} className="h-10" />)}</div>
          : items.length === 0 ? <EmptyState title={t.pay.adNone} body={t.pay.adNoneBody} />
          : (
            <ul className="divide-y divide-slate-100" data-testid="advance-list">
              {items.map((a) => (
                <li key={a.id} className="space-y-2 p-4" data-testid="advance-row">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-medium text-navy-900">
                        <bdi>{a.user.name}</bdi> · <span dir="ltr">{money(a.amount, a.currency)}</span> · {a.givenOn}{" "}
                        {a.cancelled ? <StatusChip tone="neutral">{t.pay.adCancelled}</StatusChip>
                          : <StatusChip tone={Number(a.balance) > 0 ? "warning" : "success"}>{t.pay.adBalance}: <span dir="ltr" data-testid="advance-balance">{money(a.balance, a.currency)}</span></StatusChip>}
                      </p>
                      <p className="text-sm text-slate-600"><bdi>{a.reason}</bdi>{a.cancelReason ? ` · ${t.pay.reason}: ${a.cancelReason}` : ""}</p>
                      <p className="text-sm text-slate-600">
                        {t.pay.adRepayments}: {a.repayments.length === 0 ? t.pay.adNoRepayments
                          : a.repayments.map((r) => `${money(r.amount, a.currency)} (${r.method === "payroll" ? `${t.pay.adPayrollIn} ${r.payrollMonth}` : t.pay.adMethods.cash})`).join(" · ")}
                      </p>
                    </div>
                    {isOwner && !a.cancelled && (
                      <div className="flex flex-wrap gap-2">
                        {Number(a.balance) > 0 && <Button variant="secondary" onClick={() => { setOpen({ id: a.id, kind: "repay" }); setErrors({}); }}>{t.pay.adRepay}</Button>}
                        {a.repayments.length === 0 && <Button variant="ghost" onClick={() => { setOpen({ id: a.id, kind: "cancel" }); setReason(""); }}>{t.pay.adCancel}</Button>}
                      </div>
                    )}
                  </div>
                  {open?.id === a.id && open.kind === "repay" && (
                    <div className="grid gap-3 rounded-lg bg-slate-50 p-3 sm:grid-cols-4">
                      <Field label={t.pay.adAmount} htmlFor={`${uid}-ra-${a.id}`}><Input id={`${uid}-ra-${a.id}`} dir="ltr" inputMode="decimal" value={rep.amount} onChange={(e) => setRep(patch({ amount: e.target.value }))} /></Field>
                      <Field label={t.pay.adMethod} htmlFor={`${uid}-rm-${a.id}`}>
                        <Select id={`${uid}-rm-${a.id}`} value={rep.method} onChange={(e) => setRep(patch({ method: e.target.value }))}>
                          <option value="payroll">{t.pay.adMethods.payroll}</option><option value="cash">{t.pay.adMethods.cash}</option>
                        </Select>
                      </Field>
                      {rep.method === "payroll" && <Field label={t.pay.month} htmlFor={`${uid}-rp-${a.id}`}><DateInput id={`${uid}-rp-${a.id}`} mode="month" value={rep.payrollMonth} onChange={(e) => setRep(patch({ payrollMonth: e.target.value || thisMonth() }))} /></Field>}
                      <div className="flex items-end gap-2">
                        <Button loading={busy} disabled={!rep.amount.trim()} onClick={() => void repay(a)}>{t.pay.adRepayBtn}</Button>
                        <Button variant="ghost" onClick={() => setOpen(null)}>{t.pay.cancel}</Button>
                      </div>
                    </div>
                  )}
                  {open?.id === a.id && open.kind === "cancel" && (
                    <div className="flex flex-wrap items-end gap-3 rounded-lg bg-slate-50 p-3">
                      <Field label={t.pay.adCancelReason} htmlFor={`${uid}-cr-${a.id}`}><Input id={`${uid}-cr-${a.id}`} value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} /></Field>
                      <Button variant="danger" loading={busy} disabled={reason.trim().length < 3} onClick={() => void cancel(a)}>{t.pay.coConfirm}</Button>
                      <Button variant="ghost" onClick={() => setOpen(null)}>{t.pay.cancel}</Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
      </Card>
    </div>
  );
}
