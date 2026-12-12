"use client";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { Alert, Button, Card, EmptyState, Field, Input, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { patch } from "@/lib/patch";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { money } from "@/lib/prices";
import { thisMonth } from "@/lib/spending";
import { CURRENCIES, type Rule } from "@/lib/payroll";

type Opt = { id: string; name: string };
const blank = { name: "", method: "percent", basis: "sale_price", percent: "", fixedAmount: "", fixedCurrency: "EUR", userId: "", serviceId: "", triggerEvent: "manual", note: "" };

// Commission rules. The owner writes every one; there are no default rates. A rule is never edited: to change it, retire it and add a new one,
// so the commissions already accrued keep the terms they were given.
export function RulesTab({ entityId, isOwner }: { entityId: string; isOwner: boolean }) {
  const { t } = useI18n();
  const uid = useId();
  const [rules, setRules] = useState<Rule[] | null>(null);
  const [staff, setStaff] = useState<Opt[]>([]);
  const [services, setServices] = useState<Opt[]>([]);
  const [form, setForm] = useState(blank);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { setRules((await api<{ items: Rule[] }>(`/api/v1/finance/commission-rules?legalEntityId=${entityId}`)).items); }
    catch (e) { setError(errorMessage(t, e)); setRules([]); }
  }, [entityId, t]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!isOwner) return;
    api<{ staff: Opt[] }>(`/api/v1/salaries?legalEntityId=${entityId}&month=${thisMonth()}`).then((r) => setStaff(r.staff)).catch(() => setStaff([]));
    api<{ items: Opt[] }>(`/api/v1/services?legalEntityId=${entityId}`).then((r) => setServices(r.items)).catch(() => setServices([]));
  }, [entityId, isOwner]);

  const describe = (r: Rule) => (r.method === "percent"
    ? `${r.percent}% ${t.pay.ruleOf} ${r.basis ? t.pay.bases[r.basis] : ""}`
    : `${money(r.fixedAmount, r.fixedCurrency)} ${t.pay.ruleFlat}`);

  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null); setErrors({}); setOk(null);
    const f = form;
    try {
      await api("/api/v1/finance/commission-rules", { method: "POST", body: {
        legalEntityId: entityId, name: f.name.trim(), method: f.method, triggerEvent: f.triggerEvent,
        ...(f.method === "percent" ? { basis: f.basis, percent: f.percent.trim() } : { fixedAmount: f.fixedAmount.trim(), fixedCurrency: f.fixedCurrency }),
        ...(f.userId ? { userId: f.userId } : {}), ...(f.serviceId ? { serviceId: f.serviceId } : {}), ...(f.note.trim() ? { note: f.note.trim() } : {}),
      } });
      setOk(t.pay.ruleSaved); setForm(blank); await load();
    } catch (err) { setError(errorMessage(t, err)); setErrors(fieldErrors(err)); } finally { setBusy(false); }
  }
  async function retire(id: string) {
    setError(null); setOk(null);
    try { await api(`/api/v1/finance/commission-rules/${id}/retire`, { method: "POST", body: {} }); setOk(t.pay.ruleRetireDone); await load(); }
    catch (err) { setError(errorMessage(t, err)); }
  }

  return (
    <div className="space-y-4">
      {error && <Alert tone="danger">{error}</Alert>}
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {isOwner && (
        <Card className="p-4 sm:p-6">
          <h2 className="text-base font-semibold text-navy-900">{t.pay.ruleNew}</h2>
          <form className="mt-3 grid gap-3 sm:grid-cols-3" onSubmit={save} noValidate aria-label={t.pay.ruleNew}>
            <Field label={t.pay.ruleName} htmlFor={`${uid}-n`} error={errors["name"]}><Input id={`${uid}-n`} value={form.name} maxLength={80} onChange={(e) => setForm(patch({ name: e.target.value }))} /></Field>
            <Field label={t.pay.ruleMethod} htmlFor={`${uid}-m`}>
              <Select id={`${uid}-m`} value={form.method} onChange={(e) => setForm(patch({ method: e.target.value }))}>
                <option value="percent">{t.pay.methods.percent}</option><option value="fixed">{t.pay.methods.fixed}</option>
              </Select>
            </Field>
            {form.method === "percent" ? (<>
              <Field label={t.pay.ruleBasis} htmlFor={`${uid}-b`} error={errors["basis"]}>
                <Select id={`${uid}-b`} value={form.basis} onChange={(e) => setForm(patch({ basis: e.target.value }))}>
                  {(["sale_price", "collected", "margin"] as const).map((b) => <option key={b} value={b}>{t.pay.bases[b]}</option>)}
                </Select>
              </Field>
              <Field label={t.pay.rulePercent} htmlFor={`${uid}-p`} error={errors["percent"]}><Input id={`${uid}-p`} dir="ltr" inputMode="decimal" value={form.percent} onChange={(e) => setForm(patch({ percent: e.target.value }))} /></Field>
            </>) : (<>
              <Field label={t.pay.ruleFixed} htmlFor={`${uid}-a`} error={errors["fixedAmount"]}><Input id={`${uid}-a`} dir="ltr" inputMode="decimal" value={form.fixedAmount} onChange={(e) => setForm(patch({ fixedAmount: e.target.value }))} /></Field>
              <Field label={t.pay.ruleFixedCurrency} htmlFor={`${uid}-c`} error={errors["fixedCurrency"]}>
                <Select id={`${uid}-c`} value={form.fixedCurrency} onChange={(e) => setForm(patch({ fixedCurrency: e.target.value }))}>{CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}</Select>
              </Field>
            </>)}
            <Field label={t.pay.ruleForPerson} htmlFor={`${uid}-u`}>
              <Select id={`${uid}-u`} value={form.userId} onChange={(e) => setForm(patch({ userId: e.target.value }))}>
                <option value="">{t.pay.anyone}</option>{staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </Select>
            </Field>
            <Field label={t.pay.ruleForService} htmlFor={`${uid}-s`}>
              <Select id={`${uid}-s`} value={form.serviceId} onChange={(e) => setForm(patch({ serviceId: e.target.value }))}>
                <option value="">{t.pay.anyService}</option>{services.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </Select>
            </Field>
            <Field label={t.pay.ruleTrigger} htmlFor={`${uid}-t`} hint={t.pay.ruleTriggerHint}>
              <Select id={`${uid}-t`} value={form.triggerEvent} onChange={(e) => setForm(patch({ triggerEvent: e.target.value }))}>
                {(Object.keys(t.pay.triggers) as (keyof typeof t.pay.triggers)[]).map((k) => <option key={k} value={k}>{t.pay.triggers[k]}</option>)}
              </Select>
            </Field>
            <div className="flex items-end"><Button type="submit" loading={busy} disabled={!form.name.trim()}>{t.pay.ruleSave}</Button></div>
          </form>
        </Card>
      )}
      <Card>
        {rules === null ? <div className="space-y-3 p-4" role="status" aria-label={t.common.loading}>{[0, 1].map((i) => <Skeleton key={i} className="h-10" />)}</div>
          : rules.length === 0 ? <EmptyState title={t.pay.ruleNone} body={t.pay.ruleNoneBody} />
          : (
            <ul className="divide-y divide-slate-100" data-testid="rule-list">
              {rules.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 p-4" data-testid="rule-row">
                  <div className="min-w-0">
                    <p className="font-medium text-navy-900"><bdi>{r.name}</bdi> {r.retired && <StatusChip tone="neutral">{t.pay.ruleRetired}</StatusChip>}</p>
                    <p className="text-sm text-slate-600">{describe(r)} · {r.userName ?? t.pay.anyone} · {r.serviceName ?? t.pay.anyService} · {t.pay.triggers[r.triggerEvent as keyof typeof t.pay.triggers] ?? r.triggerEvent}</p>
                  </div>
                  {isOwner && !r.retired && <Button variant="secondary" onClick={() => void retire(r.id)}>{t.pay.ruleRetire}</Button>}
                </li>
              ))}
            </ul>
          )}
      </Card>
    </div>
  );
}
