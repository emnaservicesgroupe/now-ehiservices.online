"use client";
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
import { RequiredDocsEditor } from "@/components/required-docs-editor";
import { SERVICE_KINDS, type Service, type ServiceKind, type ServicePrice } from "@/lib/services";
import { DateInput } from "@/components/date-input";

type Entity = { id: string; name: string };
const today = () => new Date().toISOString().slice(0, 10);
const EMPTY_PRICE = { candidatePrice: "", agencyPrice: "", currency: "EUR", requiredAdvance: "", validFrom: "", notes: "" };

/** One service: its price in force and, for the owner, a new price (from a date) and the full history. */
function ServiceRow({ service, isOwner, onChanged }: { service: Service; isOwner: boolean; onChanged: (s: Service) => void }) {
  const { t, locale } = useI18n();
  const uid = useId();
  const [pricing, setPricing] = useState(false);
  const [f, setF] = useState({ ...EMPTY_PRICE });
  const [history, setHistory] = useState<ServicePrice[] | null>(null);
  const [docsOpen, setDocsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const p = service.price;
  const set = (k: keyof typeof EMPTY_PRICE) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  async function savePrice(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setErrors({});
    try {
      const body: Record<string, string> = { candidatePrice: f.candidatePrice.trim(), currency: f.currency.trim() };
      for (const k of ["agencyPrice", "requiredAdvance", "validFrom", "notes"] as const) { const v = f[k].trim(); if (v) body[k] = v; }
      const h = await api<{ items: ServicePrice[] }>(`/api/v1/services/${service.id}/prices`, { method: "POST", body, idempotencyKey: newKey() });
      setHistory(h.items); setPricing(false); setF({ ...EMPTY_PRICE });
      const now = h.items.find((x) => x.validFrom <= today() && (!x.validTo || x.validTo >= today()));
      onChanged({ ...service, price: now ? { id: now.id, candidatePrice: now.candidatePrice, agencyPrice: now.agencyPrice, currency: now.currency, requiredAdvance: now.requiredAdvance, validFrom: now.validFrom } : service.price });
    } catch (err) { setError(errorMessage(t, err)); setErrors(fieldErrors(err)); } finally { setBusy(false); }
  }
  async function toggle() {
    setBusy(true); setError(null);
    try { onChanged(await api<Service>(`/api/v1/services/${service.id}`, { method: "PATCH", body: { version: service.version, status: service.status === "active" ? "inactive" : "active" } })); }
    catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }
  async function showHistory() {
    try { setHistory((await api<{ items: ServicePrice[] }>(`/api/v1/services/${service.id}/prices`)).items); }
    catch (err) { setError(errorMessage(t, err)); }
  }

  return (
    <li className="py-3" data-testid="service-row" data-status={service.status}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-semibold text-navy-900"><bdi>{service.name}</bdi></p>
          <p className="text-sm text-slate-700">{t.sv.kinds[service.kind]}{p ? <> · {fmt(t.sv.since, { date: day(p.validFrom, locale) })}</> : null}</p>
        </div>
        <div className="flex flex-col items-end gap-1 text-end">
          {p ? (
            <>
              <p className="text-base font-semibold text-navy-900" dir="ltr" data-testid="service-price">{money(p.candidatePrice, p.currency)}</p>
              {isOwner && <p className="text-xs text-slate-700">{t.sv.agencyPrice}: <span dir="ltr">{money(p.agencyPrice ?? p.candidatePrice, p.currency)}</span></p>}
              {p.requiredAdvance && <p className="text-xs text-slate-700">{fmt(t.sv.requiredAdvance, { amount: money(p.requiredAdvance, p.currency) })}</p>}
            </>
          ) : <StatusChip tone="warning">{t.sv.priceNotSet}</StatusChip>}
          {service.status === "inactive" && <StatusChip tone="done">{t.sv.inactive}</StatusChip>}
        </div>
      </div>
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button variant="ghost" onClick={() => setDocsOpen((x) => !x)} data-testid="required-docs-toggle" aria-expanded={docsOpen}>{t.rd.listTitle}</Button>
      </div>
      {docsOpen && <RequiredDocsEditor serviceId={service.id} isOwner={isOwner} />}
      {isOwner && (
        <div className="mt-2 flex flex-wrap gap-2">
          {!pricing && <Button variant="ghost" onClick={() => { setPricing(true); setF({ ...EMPTY_PRICE, currency: p?.currency ?? "EUR" }); }}>{p ? t.sv.newPrice : t.sv.setPrice}</Button>}
          {history === null && <Button variant="ghost" onClick={() => void showHistory()}>{t.sv.history}</Button>}
          <Button variant="ghost" loading={busy} onClick={() => void toggle()}>{service.status === "active" ? t.sv.deactivate : t.sv.activate}</Button>
        </div>
      )}
      {pricing && (
        <form className="mt-3 grid gap-3 sm:grid-cols-3" onSubmit={savePrice} noValidate>
          <Field label={t.sv.candidatePrice} htmlFor={`${uid}-cp`} error={errors["candidatePrice"]}><Input id={`${uid}-cp`} dir="ltr" inputMode="decimal" value={f.candidatePrice} onChange={set("candidatePrice")} required /></Field>
          <Field label={t.sv.agencyPriceOpt} htmlFor={`${uid}-ap`} error={errors["agencyPrice"]}><Input id={`${uid}-ap`} dir="ltr" inputMode="decimal" value={f.agencyPrice} onChange={set("agencyPrice")} /></Field>
          <Field label={t.sv.currency} htmlFor={`${uid}-c`} error={errors["currency"]}><Input id={`${uid}-c`} dir="ltr" maxLength={3} value={f.currency} onChange={set("currency")} /></Field>
          <Field label={t.sv.requiredAdvanceOpt} htmlFor={`${uid}-ra`} error={errors["requiredAdvance"]}><Input id={`${uid}-ra`} dir="ltr" inputMode="decimal" value={f.requiredAdvance} onChange={set("requiredAdvance")} /></Field>
          <Field label={t.sv.validFrom} htmlFor={`${uid}-vf`} error={errors["validFrom"]}><DateInput id={`${uid}-vf`} value={f.validFrom || today()} onChange={set("validFrom")} /></Field>
          <Field label={t.sv.notes} htmlFor={`${uid}-n`}><Input id={`${uid}-n`} value={f.notes} onChange={set("notes")} maxLength={500} /></Field>
          <p className="text-xs text-slate-600 sm:col-span-3">{t.sv.priceNote}</p>
          <div className="flex gap-2 sm:col-span-3">
            <Button type="submit" loading={busy} disabled={!f.candidatePrice.trim()}>{t.common.save}</Button>
            <Button variant="ghost" onClick={() => setPricing(false)}>{t.common.cancel}</Button>
          </div>
        </form>
      )}
      {history && history.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-xs text-slate-700" aria-label={t.sv.history}>
          {history.map((h) => (
            <li key={h.id}>
              <span dir="ltr">{money(h.candidatePrice, h.currency)}</span>{h.agencyPrice ? <> / <span dir="ltr">{money(h.agencyPrice, h.currency)}</span></> : null}
              {" · "}{day(h.validFrom, locale)} → {h.validTo ? day(h.validTo, locale) : t.pr.openEnded}{h.createdByName ? ` · ${h.createdByName}` : ""}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

export default function ServicesPage() {
  const { t } = useI18n();
  const { state } = useAuth();
  const uid = useId();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const [entities, setEntities] = useState<Entity[]>([]);
  const [entityId, setEntityId] = useState("");
  const [items, setItems] = useState<Service[] | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ country: "AL", kind: "employment" as ServiceKind, name: "" });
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
    try { setItems((await api<{ items: Service[] }>(`/api/v1/services?legalEntityId=${entityId}${showInactive && isOwner ? "&all=true" : ""}`)).items); }
    catch (e) { setError(errorMessage(t, e)); setItems([]); }
  }, [entityId, showInactive, isOwner, t]);
  useEffect(() => { void load(); }, [load]);

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setErrors({}); setError(null); setOk(null);
    try {
      const s = await api<Service>("/api/v1/services", { method: "POST", body: { legalEntityId: entityId, country: form.country.trim(), kind: form.kind, name: form.name.trim() }, idempotencyKey: newKey() });
      setItems((x) => [...(x ?? []), s]); setForm(patch({ name: "" })); setOpen(false); setOk(t.sv.serviceCreated);
    } catch (err) { setError(errorMessage(t, err)); setErrors(fieldErrors(err)); } finally { setBusy(false); }
  }

  const byCountry = new Map<string, Service[]>();
  for (const s of items ?? []) byCountry.set(s.country, [...(byCountry.get(s.country) ?? []), s]);
  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-navy-900">{t.sv.title}</h1>
          <p className="mt-1 max-w-2xl text-sm text-slate-700">{t.sv.subtitle}</p>
        </div>
        {isOwner && !open && <Button onClick={() => setOpen(true)}><Plus className="size-4" aria-hidden />{t.sv.addServiceType}</Button>}
      </header>
      {!isOwner && <p className="text-sm text-slate-600">{t.sv.ownerOnly}</p>}
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {error && <Alert tone="danger">{error}</Alert>}
      {entities.length > 1 && (
        <Field label={t.ag.entity} htmlFor={`${uid}-e`}><Select id={`${uid}-e`} value={entityId} onChange={(e) => setEntityId(e.target.value)}>{entities.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select></Field>
      )}
      {isOwner && open && (
        <Card className="p-4">
          <form onSubmit={create} className="grid gap-4 sm:grid-cols-3" noValidate>
            <Field label={t.sv.countryCode} htmlFor={`${uid}-c`} error={errors["country"]}><Input id={`${uid}-c`} dir="ltr" maxLength={2} value={form.country} onChange={(e) => setForm(patch({ country: e.target.value }))} /></Field>
            <Field label={t.sv.kind} htmlFor={`${uid}-k`}>
              <Select id={`${uid}-k`} value={form.kind} onChange={(e) => setForm(patch({ kind: e.target.value as ServiceKind }))}>{SERVICE_KINDS.map((k) => <option key={k} value={k}>{t.sv.kinds[k]}</option>)}</Select>
            </Field>
            <Field label={t.sv.name} htmlFor={`${uid}-n`} error={errors["name"]}><Input id={`${uid}-n`} value={form.name} onChange={(e) => setForm(patch({ name: e.target.value }))} maxLength={120} /></Field>
            <div className="flex gap-2 sm:col-span-3">
              <Button type="submit" loading={busy} disabled={form.name.trim().length < 2}>{t.common.save}</Button>
              <Button variant="ghost" onClick={() => setOpen(false)}>{t.common.cancel}</Button>
            </div>
          </form>
        </Card>
      )}
      {isOwner && (
        <label className="flex min-h-11 items-center gap-2 text-sm text-slate-800">
          <input type="checkbox" className="size-4" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />{t.sv.showInactive}
        </label>
      )}
      {items === null && !error ? <Skeleton className="h-24" /> : items && items.length === 0 ? (
        <EmptyState title={t.sv.emptyTitle} body={t.sv.emptyBody} />
      ) : [...byCountry.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([c, list]) => (
        <Card key={c} className="p-4" data-testid="service-country" data-country={c}>
          <h2 className="text-base font-semibold text-navy-900"><span aria-hidden className="me-1">{flagEmoji(c)}</span>{t.person.countries[c] ?? c}</h2>
          <ul className="divide-y divide-slate-100">
            {list.map((s) => <ServiceRow key={s.id} service={s} isOwner={isOwner}
              onChanged={(n) => { setItems((all) => (all ?? []).map((x) => (x.id === n.id ? n : x))); setOk(t.sv.changed); }} />)}
          </ul>
        </Card>
      ))}
    </div>
  );
}
