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
import { newKey, type Employer, type Job } from "@/lib/applications";
import type { Agency } from "@/lib/agencies";
import { day, money, type PriceRule } from "@/lib/prices";
import { DateInput } from "@/components/date-input";

type Entity = { id: string; name: string };
const today = () => new Date().toISOString().slice(0, 10);
const EMPTY = { legalEntityId: "", partnerKind: "agency" as "agency" | "employer", partnerId: "", mode: "priced" as "priced" | "free",
  amount: "", currency: "EUR", jobId: "", destinationCountry: "", profession: "", validFrom: "", validTo: "", agreementRef: "", notes: "" };

/** One rule: what it applies to, its amount, and (for the owner) ending or reactivating it with a reason. */
function RuleRow({ rule, isOwner, onChanged }: { rule: PriceRule; isOwner: boolean; onChanged: (r: PriceRule) => void }) {
  const { t, locale } = useI18n();
  const uid = useId();
  const [ending, setEnding] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scope = [rule.job ? `${t.pr.offerCtx}: ${rule.job.title}` : null, rule.destinationCountry, rule.department?.name, rule.profession].filter(Boolean).join(" · ");
  async function setStatus(status: "active" | "inactive", e?: FormEvent) {
    e?.preventDefault();
    setBusy(true); setError(null);
    try {
      onChanged(await api<PriceRule>(`/api/v1/price-rules/${rule.id}`, { method: "PATCH", body: { version: rule.version, status, ...(reason.trim() ? { reason: reason.trim() } : {}) }, idempotencyKey: newKey() }));
      setEnding(false); setReason("");
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }
  return (
    <li className="py-3" data-testid="price-rule" data-status={rule.status}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-semibold text-navy-900"><bdi>{rule.partner.name}</bdi></p>
          <p className="text-sm text-slate-700">{t.pr.level[rule.level]}{scope ? <> · <bdi>{scope}</bdi></> : null}</p>
          <p className="mt-0.5 text-xs text-slate-600">
            {fmt(t.pr.validRange, { from: day(rule.validFrom, locale), to: rule.validTo ? day(rule.validTo, locale) : t.pr.openEnded })}
            {rule.agreementRef ? <> · <bdi>{rule.agreementRef}</bdi></> : null}
          </p>
        </div>
        <div className="flex flex-col items-end gap-1">
          <p className="text-base font-semibold text-navy-900" dir="ltr">{rule.mode === "free" ? `${t.pr.freeLabel} (${rule.currency})` : money(rule.amount, rule.currency)}</p>
          <div className="flex gap-2">
            <StatusChip tone={rule.direction === "sale" ? "info" : "neutral"}>{rule.direction === "sale" ? t.pr.sale : t.pr.cost}</StatusChip>
            {rule.status === "inactive" && <StatusChip tone="done">{t.pr.inactive}</StatusChip>}
          </div>
        </div>
      </div>
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      {isOwner && rule.status === "active" && !ending && <Button className="mt-2" variant="ghost" onClick={() => setEnding(true)}>{t.pr.end}</Button>}
      {isOwner && ending && (
        <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(e) => void setStatus("inactive", e)}>
          <Field label={t.pr.endReason} htmlFor={`${uid}-r`}><Input id={`${uid}-r`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} /></Field>
          <Button type="submit" loading={busy}>{t.pr.end}</Button>
          <Button variant="ghost" onClick={() => setEnding(false)}>{t.common.cancel}</Button>
        </form>
      )}
      {isOwner && rule.status === "inactive" && <Button className="mt-2" variant="ghost" loading={busy} onClick={() => void setStatus("active")}>{t.pr.reactivate}</Button>}
    </li>
  );
}

export default function PricesPage() {
  const { t } = useI18n();
  const { state } = useAuth();
  const uid = useId();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const [rules, setRules] = useState<PriceRule[] | null>(null);
  const [showEnded, setShowEnded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ ...EMPTY });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [entities, setEntities] = useState<Entity[]>([]);
  const [agencies, setAgencies] = useState<Agency[]>([]);
  const [employers, setEmployers] = useState<Employer[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);

  const load = useCallback(async () => {
    try { setRules((await api<{ items: PriceRule[] }>(`/api/v1/price-rules?status=${showEnded ? "all" : "active"}`)).items); }
    catch (e) { setError(errorMessage(t, e)); }
  }, [showEnded, t]);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (!open || entities.length) return;
    Promise.all([
      api<{ items: Entity[] }>("/api/v1/reference/entities"),
      api<{ items: Agency[] }>("/api/v1/agencies?limit=200"),
      api<{ items: Employer[] }>("/api/v1/employers?limit=200"),
      api<{ items: Job[] }>("/api/v1/jobs?limit=200"),
    ]).then(([e, a, em, j]) => {
      setEntities(e.items); setAgencies(a.items); setEmployers(em.items); setJobs(j.items);
      setForm((x) => (x.legalEntityId || !e.items[0] ? x : { ...x, legalEntityId: e.items[0].id }));
    }).catch((err) => setError(errorMessage(t, err)));
  }, [open, entities.length, t]);

  const partners = form.partnerKind === "agency"
    ? agencies.filter((a) => a.status !== "archived" && a.legalEntityId === form.legalEntityId).map((a) => ({ id: a.id, name: `${a.name} (${a.country})` }))
    : employers.filter((e) => e.legalEntityId === form.legalEntityId).map((e) => ({ id: e.id, name: e.name }));
  const offers = jobs.filter((j) => (form.partnerKind === "employer" ? j.employerId === form.partnerId : true));

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setErrors({}); setError(null); setOk(null);
    try {
      const body: Record<string, string> = { legalEntityId: form.legalEntityId, partnerKind: form.partnerKind, partnerId: form.partnerId,
        mode: form.partnerKind === "employer" ? form.mode : "priced", currency: form.currency.trim() };
      if (body["mode"] === "priced") body["amount"] = form.amount.trim();
      for (const k of ["jobId", "destinationCountry", "profession", "validFrom", "validTo", "agreementRef", "notes"] as const) {
        const v = form[k].trim(); if (v) body[k] = v;
      }
      const created = await api<PriceRule>("/api/v1/price-rules", { method: "POST", body, idempotencyKey: newKey() });
      setRules((r) => [created, ...(r ?? [])]);
      setForm((x) => ({ ...EMPTY, legalEntityId: x.legalEntityId })); setOk(t.pr.createdOk); setOpen(false);
    } catch (err) { setError(errorMessage(t, err)); setErrors(fieldErrors(err)); } finally { setBusy(false); }
  }

  const set = (k: keyof typeof EMPTY) => (e: { target: { value: string } }) => setForm(patch({ [k]: e.target.value }));
  const groups: Array<["sale" | "cost", string]> = [["sale", t.pr.agency], ["cost", t.pr.employer]];
  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-navy-900">{t.pr.title}</h1>
          <p className="mt-1 max-w-2xl text-sm text-slate-700">{t.pr.subtitle}</p>
        </div>
        {isOwner && !open && <Button onClick={() => setOpen(true)}><Plus className="size-4" aria-hidden />{t.pr.add}</Button>}
      </header>
      <p className="text-sm text-slate-700">{t.pr.order}</p>
      {!isOwner && <p className="text-sm text-slate-600">{t.pr.ownerOnly}</p>}
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {error && <Alert tone="danger">{error}</Alert>}

      {isOwner && open && (
        <Card className="p-4">
          <form onSubmit={create} className="grid gap-4 sm:grid-cols-2" noValidate>
            {entities.length > 1 && (
              <Field label={t.ag.entity} htmlFor={`${uid}-e`}><Select id={`${uid}-e`} value={form.legalEntityId} onChange={set("legalEntityId")}>{entities.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select></Field>
            )}
            <Field label={t.pr.partnerKind} htmlFor={`${uid}-k`}>
              <Select id={`${uid}-k`} value={form.partnerKind} onChange={(e) => setForm(patch({ partnerKind: e.target.value as "agency" | "employer", partnerId: "", jobId: "", mode: "priced" }))}>
                <option value="agency">{t.pr.agency}</option><option value="employer">{t.pr.employer}</option>
              </Select>
            </Field>
            <Field label={t.pr.partner} htmlFor={`${uid}-p`} error={errors["partnerId"]}>
              <Select id={`${uid}-p`} value={form.partnerId} onChange={(e) => setForm(patch({ partnerId: e.target.value, jobId: "" }))} required>
                <option value="">{t.common.none}</option>
                {partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </Select>
            </Field>
            {form.partnerKind === "employer" && (
              <Field label={t.pr.mode} htmlFor={`${uid}-m`}>
                <Select id={`${uid}-m`} value={form.mode} onChange={(e) => setForm(patch({ mode: e.target.value as "priced" | "free" }))}>
                  <option value="priced">{t.pr.paid}</option><option value="free">{t.pr.free}</option>
                </Select>
              </Field>
            )}
            {(form.partnerKind === "agency" || form.mode === "priced") && (
              <Field label={t.pr.amount} htmlFor={`${uid}-a`} error={errors["amount"]}><Input id={`${uid}-a`} inputMode="decimal" dir="ltr" value={form.amount} onChange={set("amount")} required /></Field>
            )}
            <Field label={t.pr.currency} htmlFor={`${uid}-c`} error={errors["currency"]}><Input id={`${uid}-c`} dir="ltr" maxLength={3} value={form.currency} onChange={set("currency")} required /></Field>
            <Field label={t.pr.offer} htmlFor={`${uid}-j`} error={errors["jobId"]}>
              <Select id={`${uid}-j`} value={form.jobId} onChange={set("jobId")}>
                <option value="">{t.pr.anyOffer}</option>
                {offers.map((j) => <option key={j.id} value={j.id}>{j.title} — {j.employerName ?? ""} ({j.country})</option>)}
              </Select>
            </Field>
            {!form.jobId && (
              <>
                <Field label={t.pr.country} htmlFor={`${uid}-d`} error={errors["destinationCountry"]}><Input id={`${uid}-d`} dir="ltr" maxLength={2} value={form.destinationCountry} onChange={set("destinationCountry")} /></Field>
                <Field label={t.pr.profession} htmlFor={`${uid}-pr`} error={errors["profession"]}><Input id={`${uid}-pr`} value={form.profession} onChange={set("profession")} maxLength={120} /></Field>
              </>
            )}
            <Field label={t.pr.validFrom} htmlFor={`${uid}-f`} error={errors["validFrom"]}><DateInput id={`${uid}-f`} value={form.validFrom || today()} onChange={set("validFrom")} /></Field>
            <Field label={t.pr.validTo} htmlFor={`${uid}-t`} error={errors["validTo"]}><DateInput id={`${uid}-t`} value={form.validTo} onChange={set("validTo")} /></Field>
            <Field label={t.pr.agreementRef} htmlFor={`${uid}-r`}><Input id={`${uid}-r`} value={form.agreementRef} onChange={set("agreementRef")} maxLength={120} /></Field>
            <Field label={t.pr.notes} htmlFor={`${uid}-n`}><Input id={`${uid}-n`} value={form.notes} onChange={set("notes")} maxLength={1000} /></Field>
            <div className="flex gap-2 sm:col-span-2">
              <Button type="submit" loading={busy} disabled={!form.partnerId}>{t.pr.create}</Button>
              <Button variant="ghost" onClick={() => setOpen(false)}>{t.common.cancel}</Button>
            </div>
          </form>
        </Card>
      )}

      <label className="flex min-h-11 items-center gap-2 text-sm text-slate-800">
        <input type="checkbox" className="size-4" checked={showEnded} onChange={(e) => setShowEnded(e.target.checked)} />{t.pr.showEnded}
      </label>
      {rules === null && !error ? <Skeleton className="h-24" /> : rules && rules.length === 0 ? (
        <EmptyState title={isOwner ? t.pr.emptyTitle : t.pr.none} body={t.pr.emptyBody} />
      ) : rules && groups.map(([dir, label]) => {
        const items = rules.filter((r) => r.direction === dir);
        if (!items.length) return null;
        return (
          <Card key={dir} className="p-4">
            <h2 className="text-base font-semibold text-navy-900">{label}</h2>
            <ul className="divide-y divide-slate-100">
              {items.map((r) => <RuleRow key={r.id} rule={r} isOwner={isOwner}
                onChanged={(n) => { setRules((all) => (all ?? []).map((x) => (x.id === n.id ? n : x)).filter((x) => showEnded || x.status === "active")); setOk(t.pr.changed); }} />)}
            </ul>
          </Card>
        );
      })}
    </div>
  );
}
