"use client";
import { LogoEditor, LogoImage } from "@/components/logo";
import { patch } from "@/lib/patch";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { Alert, Button, Card, EmptyState, Field, Input, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { Plus } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { newKey } from "@/lib/applications";
import { day, money } from "@/lib/prices";
import { flagEmoji } from "@/lib/flags";
import { BALANCE_DUE, type DealHistory, type Recruiter } from "@/lib/recruiters";
import { DateInput } from "@/components/date-input";

type Entity = { id: string; name: string };
const today = () => new Date().toISOString().slice(0, 10);
const EMPTY = { name: "", country: "NP", city: "", contactPerson: "", phone: "", email: "", notes: "" };
const EMPTY_DEAL = { costPerCandidate: "", currency: "EUR", advance: "", balanceDue: "travelled", validFrom: "", notes: "" };

/** One recruitment company: contacts, the deal in force and, for the owner, a new deal and the deal history. */
function RecruiterRow({ r, isOwner, canManage, onChanged }: { r: Recruiter; isOwner: boolean; canManage: boolean; onChanged: (x: Recruiter) => void }) {
  const { t, locale } = useI18n();
  const uid = useId();
  const [dealing, setDealing] = useState(false);
  const [logo, setLogo] = useState(false);
  const [f, setF] = useState({ ...EMPTY_DEAL });
  const [history, setHistory] = useState<DealHistory[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = (k: keyof typeof EMPTY_DEAL) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const d = r.deal;

  async function saveDeal(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setErrors({});
    try {
      const body: Record<string, string> = { costPerCandidate: f.costPerCandidate.trim(), currency: f.currency.trim(), balanceDue: f.balanceDue };
      for (const k of ["advance", "validFrom", "notes"] as const) { const v = f[k].trim(); if (v) body[k] = v; }
      const h = await api<{ items: DealHistory[] }>(`/api/v1/recruiters/${r.id}/deals`, { method: "POST", body, idempotencyKey: newKey() });
      setHistory(h.items); setDealing(false); setF({ ...EMPTY_DEAL });
      const now = h.items.find((x) => x.validFrom <= today() && (!x.validTo || x.validTo >= today()));
      onChanged({ ...r, deal: now ? { id: now.id, costPerCandidate: now.costPerCandidate, currency: now.currency, advance: now.advance, balanceDue: now.balanceDue, validFrom: now.validFrom } : r.deal });
    } catch (err) { setError(errorMessage(t, err)); setErrors(fieldErrors(err)); } finally { setBusy(false); }
  }
  async function toggle() {
    setBusy(true); setError(null);
    try { onChanged(await api<Recruiter>(`/api/v1/recruiters/${r.id}`, { method: "PATCH", body: { version: r.version, status: r.status === "active" ? "inactive" : "active" } })); }
    catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }
  async function showHistory() {
    try { setHistory((await api<{ items: DealHistory[] }>(`/api/v1/recruiters/${r.id}/deals`)).items); }
    catch (err) { setError(errorMessage(t, err)); }
  }

  return (
    <li className="py-3" data-testid="recruiter-row" data-status={r.status}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-3"><LogoImage kind="recruiter" id={r.id} alt={`${t.lo.logoOf} ${r.name}`} className="h-8 max-w-[7rem]" /><p className="font-semibold text-navy-900"><bdi>{r.name}</bdi></p></div>
          <p className="text-sm text-slate-700">
            {[r.city, r.contactPerson].filter(Boolean).join(" · ")}
            {r.phone && <> · <span dir="ltr">{r.phone}</span></>}
            {r.email && <> · <span dir="ltr">{r.email}</span></>}
          </p>
          <p className="text-xs text-slate-600">{fmt(t.rc.candidates, { n: String(r.candidates) })}</p>
        </div>
        <div className="flex flex-col items-end gap-1 text-end" data-testid="recruiter-deal">
          {d ? (
            d.costPerCandidate ? (
              <>
                <p className="text-base font-semibold text-navy-900" dir="ltr">{fmt(t.rc.perCandidate, { amount: money(d.costPerCandidate, d.currency) })}</p>
                {d.advance && Number(d.advance) > 0 && <p className="text-xs text-slate-700">{fmt(t.rc.advance, { amount: money(d.advance, d.currency) })}</p>}
                <p className="text-xs text-slate-700">{fmt(t.rc.balanceOn, { when: t.rc.due[d.balanceDue] ?? d.balanceDue })}</p>
              </>
            ) : <p className="text-xs text-slate-600">{t.rc.dealHidden}</p>
          ) : <StatusChip tone="warning">{t.rc.noDeal}</StatusChip>}
          {r.status === "inactive" && <StatusChip tone="done">{t.rc.inactive}</StatusChip>}
        </div>
      </div>
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      <div className="mt-2 flex flex-wrap gap-2">
        {isOwner && !dealing && <Button variant="ghost" onClick={() => { setDealing(true); setF({ ...EMPTY_DEAL, currency: d?.currency ?? "EUR" }); }}>{d ? t.rc.newDeal : t.rc.setDeal}</Button>}
        {isOwner && history === null && <Button variant="ghost" onClick={() => void showHistory()}>{t.rc.history}</Button>}
        {canManage && <Button variant="ghost" loading={busy} onClick={() => void toggle()}>{r.status === "active" ? t.rc.deactivate : t.rc.activate}</Button>}
        <Button variant="ghost" aria-expanded={logo} onClick={() => setLogo((v) => !v)}>{t.lo.toggle}</Button>
      </div>
      {logo && <div className="mt-3"><LogoEditor kind="recruiter" id={r.id} name={r.name} canEdit={canManage} /></div>}
      {dealing && (
        <form className="mt-3 grid gap-3 sm:grid-cols-3" onSubmit={saveDeal} noValidate data-testid="deal-form">
          <Field label={t.rc.cost} htmlFor={`${uid}-c`} error={errors["costPerCandidate"]}><Input id={`${uid}-c`} dir="ltr" inputMode="decimal" value={f.costPerCandidate} onChange={set("costPerCandidate")} required /></Field>
          <Field label={t.rc.currency} htmlFor={`${uid}-cur`} error={errors["currency"]}><Input id={`${uid}-cur`} dir="ltr" maxLength={3} value={f.currency} onChange={set("currency")} /></Field>
          <Field label={t.rc.advanceOpt} htmlFor={`${uid}-a`} error={errors["advance"]}><Input id={`${uid}-a`} dir="ltr" inputMode="decimal" value={f.advance} onChange={set("advance")} /></Field>
          <Field label={t.rc.balanceDue} htmlFor={`${uid}-b`}>
            <Select id={`${uid}-b`} value={f.balanceDue} onChange={set("balanceDue")}>{BALANCE_DUE.map((k) => <option key={k} value={k}>{t.rc.due[k]}</option>)}</Select>
          </Field>
          <Field label={t.rc.validFrom} htmlFor={`${uid}-vf`} error={errors["validFrom"]}><DateInput id={`${uid}-vf`} value={f.validFrom || today()} onChange={set("validFrom")} /></Field>
          <Field label={t.rc.notes} htmlFor={`${uid}-n`}><Input id={`${uid}-n`} value={f.notes} onChange={set("notes")} maxLength={500} /></Field>
          <p className="text-xs text-slate-600 sm:col-span-3">{t.rc.dealNote}</p>
          <div className="flex gap-2 sm:col-span-3">
            <Button type="submit" loading={busy} disabled={!f.costPerCandidate.trim()}>{t.common.save}</Button>
            <Button variant="ghost" onClick={() => setDealing(false)}>{t.common.cancel}</Button>
          </div>
        </form>
      )}
      {history && history.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-xs text-slate-700" aria-label={t.rc.history}>
          {history.map((h) => (
            <li key={h.id}>
              <span dir="ltr">{money(h.costPerCandidate, h.currency)}</span>{Number(h.advance) > 0 ? <> ({fmt(t.rc.advance, { amount: money(h.advance, h.currency) })})</> : null}
              {" · "}{day(h.validFrom, locale)} → {h.validTo ? day(h.validTo, locale) : t.pr.openEnded}{h.createdByName ? ` · ${h.createdByName}` : ""}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

export default function RecruitersPage() {
  const { t } = useI18n();
  const { state, can } = useAuth();
  const uid = useId();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const canManage = isOwner || can("recruiter:manage");
  const [entities, setEntities] = useState<Entity[]>([]);
  const [entityId, setEntityId] = useState("");
  const [items, setItems] = useState<Recruiter[] | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ ...EMPTY });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  useEffect(() => {
    api<{ items: Entity[] }>("/api/v1/reference/entities").then((e) => { setEntities(e.items); setEntityId((x) => x || e.items[0]?.id || ""); })
      .catch((err) => setError(errorMessage(t, err)));
  }, [t]);
  const load = useCallback(async () => {
    if (!entityId) return;
    try { setItems((await api<{ items: Recruiter[] }>(`/api/v1/recruiters?legalEntityId=${entityId}${showInactive ? "&all=true" : ""}`)).items); }
    catch (e) { setError(errorMessage(t, e)); setItems([]); }
  }, [entityId, showInactive, t]);
  useEffect(() => { void load(); }, [load]);

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setErrors({}); setError(null); setOk(null);
    try {
      const body: Record<string, string> = { legalEntityId: entityId, name: form.name.trim(), country: form.country.trim() };
      for (const k of ["city", "contactPerson", "phone", "email", "notes"] as const) { const v = form[k].trim(); if (v) body[k] = v; }
      const r = await api<Recruiter>("/api/v1/recruiters", { method: "POST", body, idempotencyKey: newKey() });
      setItems((x) => [...(x ?? []), r]); setForm({ ...EMPTY, country: form.country }); setOpen(false); setOk(t.rc.created);
    } catch (err) { setError(errorMessage(t, err)); setErrors(fieldErrors(err)); } finally { setBusy(false); }
  }

  const set = (k: keyof typeof EMPTY) => (e: { target: { value: string } }) => setForm(patch({ [k]: e.target.value }));
  const byCountry = new Map<string, Recruiter[]>();
  for (const r of items ?? []) byCountry.set(r.country, [...(byCountry.get(r.country) ?? []), r]);
  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-navy-900">{t.rc.title}</h1>
          <p className="mt-1 max-w-2xl text-sm text-slate-700">{t.rc.subtitle}</p>
        </div>
        {canManage && !open && <Button onClick={() => setOpen(true)}><Plus className="size-4" aria-hidden />{t.rc.add}</Button>}
      </header>
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {error && <Alert tone="danger">{error}</Alert>}
      {entities.length > 1 && (
        <Field label={t.ag.entity} htmlFor={`${uid}-e`}><Select id={`${uid}-e`} value={entityId} onChange={(e) => setEntityId(e.target.value)}>{entities.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select></Field>
      )}
      {canManage && open && (
        <Card className="p-4">
          <form onSubmit={create} className="grid gap-4 sm:grid-cols-3" noValidate data-testid="recruiter-form">
            <Field label={t.rc.name} htmlFor={`${uid}-n`} error={errors["name"]}><Input id={`${uid}-n`} value={form.name} onChange={set("name")} maxLength={160} /></Field>
            <Field label={t.rc.countryCode} htmlFor={`${uid}-c`} error={errors["country"]}><Input id={`${uid}-c`} dir="ltr" maxLength={2} value={form.country} onChange={set("country")} /></Field>
            <Field label={t.rc.city} htmlFor={`${uid}-ci`}><Input id={`${uid}-ci`} value={form.city} onChange={set("city")} maxLength={80} /></Field>
            <Field label={t.rc.contactPerson} htmlFor={`${uid}-p`}><Input id={`${uid}-p`} value={form.contactPerson} onChange={set("contactPerson")} maxLength={120} /></Field>
            <Field label={t.rc.phone} htmlFor={`${uid}-ph`} error={errors["phone"]}><Input id={`${uid}-ph`} dir="ltr" type="tel" value={form.phone} onChange={set("phone")} maxLength={40} /></Field>
            <Field label={t.rc.email} htmlFor={`${uid}-em`} error={errors["email"]}><Input id={`${uid}-em`} dir="ltr" type="email" value={form.email} onChange={set("email")} maxLength={200} /></Field>
            <div className="sm:col-span-3"><Field label={t.rc.notes} htmlFor={`${uid}-no`}><Input id={`${uid}-no`} value={form.notes} onChange={set("notes")} maxLength={1000} /></Field></div>
            <div className="flex gap-2 sm:col-span-3">
              <Button type="submit" loading={busy} disabled={form.name.trim().length < 2 || form.country.trim().length !== 2}>{t.common.save}</Button>
              <Button variant="ghost" onClick={() => setOpen(false)}>{t.common.cancel}</Button>
            </div>
          </form>
        </Card>
      )}
      <label className="flex min-h-11 items-center gap-2 text-sm text-slate-800">
        <input type="checkbox" className="size-4" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />{t.rc.showInactive}
      </label>
      {items === null && !error ? <Skeleton className="h-24" /> : items && items.length === 0 ? (
        <EmptyState title={t.rc.emptyTitle} body={t.rc.emptyBody} />
      ) : [...byCountry.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([c, list]) => (
        <Card key={c} className="p-4" data-testid="recruiter-country" data-country={c}>
          <h2 className="text-base font-semibold text-navy-900"><span aria-hidden className="me-1">{flagEmoji(c)}</span>{t.person.countries[c] ?? c}</h2>
          <ul className="divide-y divide-slate-100">
            {list.map((r) => <RecruiterRow key={r.id} r={r} isOwner={isOwner} canManage={canManage}
              onChanged={(n) => { setItems((all) => (all ?? []).map((x) => (x.id === n.id ? n : x))); setOk(t.rc.changed); }} />)}
          </ul>
        </Card>
      ))}
    </div>
  );
}
