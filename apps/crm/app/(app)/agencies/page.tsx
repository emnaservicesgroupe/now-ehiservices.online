"use client";
import { patch } from "@/lib/patch";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { Alert, Button, Card, EmptyState, Field, Input, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { Plus, Search } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { newKey } from "@/lib/applications";
import { tiranaToday } from "@/lib/candidates";
import { isOverdue, STATUS_TONE, type Agency, type FollowUp } from "@/lib/agencies";

type Entity = { id: string; name: string };
const EMPTY = { legalEntityId: "", parentAgencyId: "", name: "", country: "", city: "", contactPerson: "", phone: "", whatsapp: "", email: "", website: "", notes: "" };

/** My follow-ups that are due today or overdue (Tirana days), so the day's agency work is one list. */
function MyFollowUps() {
  const { t, date } = useI18n();
  const [items, setItems] = useState<FollowUp[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    Promise.all([
      api<{ items: FollowUp[] }>("/api/v1/agency-follow-ups?due=overdue"),
      api<{ items: FollowUp[] }>("/api/v1/agency-follow-ups?due=today"),
    ]).then(([o, d]) => setItems([...o.items, ...d.items])).catch((e) => setError(errorMessage(t, e)));
  }, [t]);
  const today = tiranaToday();
  return (
    <Card className="p-4" data-testid="my-follow-ups">
      <h2 className="text-base font-semibold text-navy-900">{t.ag.myWork}</h2>
      {error && <Alert tone="danger">{error}</Alert>}
      {items === null && !error ? <Skeleton className="mt-3 h-8" /> : items && items.length === 0 ? (
        <p className="mt-2 text-sm text-slate-600">{t.ag.myWorkEmpty}</p>
      ) : items && (
        <ul className="mt-2 divide-y divide-slate-100">
          {items.map((x) => (
            <li key={x.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div className="min-w-0">
                <Link href={`/agencies/${x.agency.id}`} className="font-medium text-navy-900 underline-offset-2 hover:underline">{x.agency.name}</Link>
                <p className="text-sm text-slate-700">{x.purpose}</p>
              </div>
              <div className="flex items-center gap-2 text-sm text-slate-600">
                <StatusChip tone={isOverdue(x.dueAt, today) ? "danger" : "attention"}>{isOverdue(x.dueAt, today) ? t.ag.overdue : t.ag.today}</StatusChip>
                <span>{date(x.dueAt)}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export default function AgenciesPage() {
  const { t, f, date } = useI18n();
  const { can, state } = useAuth();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const uid = useId();
  const [items, setItems] = useState<Agency[] | null>(null);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState("");
  const [filters, setFilters] = useState({ status: "", owner: "", followUp: "", review: false });
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [entities, setEntities] = useState<Entity[]>([]);
  const [form, setForm] = useState(EMPTY);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const intent = useRef(newKey());
  const seq = useRef(0);
  const [mains, setMains] = useState<Agency[]>([]);
  // "Add sub-agency" on an agency page opens this form with that agency as the main one.
  useEffect(() => {
    const p = new URLSearchParams(window.location.search).get("parent");
    if (p) { setOpen(true); setForm((x) => ({ ...x, parentAgencyId: p })); }
  }, []);
  useEffect(() => {
    if (!open) return;
    api<{ items: Agency[] }>("/api/v1/agencies?limit=200").then((r) => setMains(r.items.filter((x) => !x.parent))).catch(() => setMains([]));
  }, [open]);

  const load = useCallback(async (search: string) => {
    const my = ++seq.current;
    setError(null);
    try {
      const qs = new URLSearchParams({ limit: "200" });
      if (search) qs.set("q", search);
      if (filters.status) qs.set("status", filters.status);
      if (filters.owner) qs.set("owner", filters.owner);
      if (filters.followUp) qs.set("followUp", filters.followUp);
      if (filters.review) qs.set("review", "1");
      const r = await api<{ items: Agency[]; total: number }>(`/api/v1/agencies?${qs}`);
      if (my === seq.current) { setItems(r.items); setTotal(r.total); }
    } catch (e) { if (my === seq.current) { setError(errorMessage(t, e)); setItems([]); } }
  }, [t, filters]);
  useEffect(() => { void load(q.trim()); }, [load]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open || entities.length) return;
    api<{ items: Entity[] }>("/api/v1/reference/entities")
      .then(({ items: e }) => { setEntities(e); setForm((x) => (x.legalEntityId || !e[0] ? x : { ...x, legalEntityId: e[0].id })); })
      .catch((err) => setError(errorMessage(t, err)));
  }, [open, entities.length, t]);

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setErrors({}); setOk(null);
    try {
      const body: Record<string, string> = { legalEntityId: form.legalEntityId, name: form.name.trim(), country: form.country.trim() };
      for (const k of ["city", "contactPerson", "phone", "whatsapp", "email", "website", "notes", "parentAgencyId"] as const) if (form[k].trim()) body[k] = form[k].trim();
      await api<Agency>("/api/v1/agencies", { method: "POST", idempotencyKey: intent.current, body });
      intent.current = newKey();
      setForm((x) => ({ ...EMPTY, legalEntityId: x.legalEntityId })); setOk(t.ag.createdOk); setOpen(false);
      await load(q.trim());
    } catch (err) {
      setError(errorMessage(t, err)); setErrors(fieldErrors(err));
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) intent.current = newKey();
    } finally { setBusy(false); }
  }

  const text = (k: keyof typeof EMPTY, label: string, extra: Record<string, unknown> = {}) => (
    <Field label={label} htmlFor={`${uid}-${k}`} error={errors[k]}>
      <Input id={`${uid}-${k}`} value={form[k]} onChange={(e) => setForm(patch({ [k]: e.target.value }))} {...extra} />
    </Field>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold text-navy-900">{t.ag.title}</h1><p className="mt-1 max-w-3xl text-sm text-slate-600">{t.ag.subtitle}</p></div>
        {can("agency:create") && <Button onClick={() => setOpen((o) => !o)} aria-expanded={open}><Plus className="size-4" aria-hidden />{t.ag.add}</Button>}
      </div>

      {error && <Alert tone="danger">{error}</Alert>}
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}

      {open && (
        <Card className="p-4 sm:p-6">
          <form onSubmit={create} className="grid gap-3 sm:grid-cols-3" noValidate aria-label={t.ag.add}>
            {text("name", t.ag.name, { maxLength: 160, required: true })}
            {text("country", t.ag.country, { maxLength: 2, required: true, autoCapitalize: "characters" })}
            {text("city", t.ag.city, { maxLength: 120 })}
            {text("contactPerson", t.ag.contactPerson, { maxLength: 120 })}
            {text("phone", t.ag.phone, { maxLength: 40, inputMode: "tel", placeholder: t.ag.phoneHint, dir: "ltr" })}
            {text("whatsapp", t.ag.whatsapp, { maxLength: 40, inputMode: "tel", placeholder: t.ag.phoneHint, dir: "ltr" })}
            {text("email", t.ag.email, { maxLength: 254, type: "email", dir: "ltr" })}
            {text("website", t.ag.website, { maxLength: 300, dir: "ltr" })}
            {entities.length > 1 && (
              <Field label={t.ag.entity} htmlFor={`${uid}-e`}><Select id={`${uid}-e`} value={form.legalEntityId} onChange={(e) => setForm(patch({ legalEntityId: e.target.value }))}>{entities.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select></Field>
            )}
            <Field label={t.ad.under} htmlFor={`${uid}-par`}>
              <Select id={`${uid}-par`} value={form.parentAgencyId} onChange={(e) => setForm(patch({ parentAgencyId: e.target.value }))}>
                <option value="">{t.ad.none}</option>
                {mains.map((m) => <option key={m.id} value={m.id}>{m.name} ({m.country})</option>)}
              </Select>
            </Field>
            <div className="sm:col-span-3">{text("notes", t.ag.notes, { maxLength: 2000 })}</div>
            <div className="flex items-end justify-end sm:col-span-3">
              <Button type="submit" loading={busy} disabled={form.name.trim().length < 2 || !/^[A-Za-z]{2}$/.test(form.country.trim()) || !form.legalEntityId}>{t.ag.create}</Button>
            </div>
          </form>
        </Card>
      )}

      <MyFollowUps />

      <Card className="space-y-3 p-3 sm:p-4">
        <form role="search" className="relative" onSubmit={(e) => { e.preventDefault(); void load(q.trim()); }}>
          <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" aria-hidden />
          <Input aria-label={t.common.search} placeholder={t.ag.searchPh} value={q} onChange={(e) => setQ(e.target.value)} className="ps-9" />
        </form>
        <div className="grid gap-2 sm:grid-cols-4">
          <Select aria-label={t.ag.statusAll} value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })}>
            <option value="">{t.ag.statusAll}</option>
            {Object.entries(t.ag.status).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </Select>
          <Select aria-label={t.ag.ownerAll} value={filters.owner} onChange={(e) => setFilters({ ...filters, owner: e.target.value })}>
            <option value="">{t.ag.ownerAll}</option>
            <option value="me">{t.ag.ownerMe}</option>
            {isOwner && <option value="unassigned">{t.ag.ownerNone}</option>}
          </Select>
          <Select aria-label={t.ag.fuAny} value={filters.followUp} onChange={(e) => setFilters({ ...filters, followUp: e.target.value })}>
            <option value="">{t.ag.fuAny}</option>
            <option value="today">{t.ag.fuToday}</option>
            <option value="overdue">{t.ag.fuOverdue}</option>
          </Select>
          <label className="flex min-h-11 items-center gap-2 text-sm text-slate-700">
            <input type="checkbox" className="size-4" checked={filters.review} onChange={(e) => setFilters({ ...filters, review: e.target.checked })} />{t.ag.reviewOnly}
          </label>
        </div>
        <p className="text-sm text-slate-600" aria-live="polite">{items && f(t.common.showing, { n: items.length, total })}</p>
      </Card>

      <Card className="overflow-hidden">
        {items === null ? (
          <div className="space-y-3 p-4" role="status" aria-label={t.common.loading}>{[0, 1, 2].map((i) => <Skeleton key={i} className="h-12" />)}</div>
        ) : items.length === 0 ? (
          <EmptyState title={q || filters.status || filters.owner || filters.followUp || filters.review ? t.ag.none : t.ag.emptyTitle} body={t.ag.emptyBody} />
        ) : (
          <ul className="divide-y divide-slate-100">
            {items.map((x) => (
              <li key={x.id} data-testid="agency">
                <Link href={`/agencies/${x.id}`} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-slate-50">
                  <div className="min-w-0">
                    <p className="truncate font-medium text-navy-900">{x.name}</p>
                    <p className="text-xs text-slate-600">
                      {[x.country, x.city].filter(Boolean).join(" · ")} · {x.owner ? f(t.ag.responsible, { name: x.owner.name }) : t.ag.unassigned}
                      {" · "}{x.nextFollowUp ? f(t.ag.nextFollowUp, { date: date(x.nextFollowUp) }) : t.ag.noFollowUp}
                      {" · "}{f(t.ag.candidates, { n: x.candidateCount })}
                      {x.parent && <>{" · "}{f(t.ad.subOf, { name: x.parent.name })}</>}
                      {x.subAgencyCount > 0 && <>{" · "}{f(t.ad.subs, { n: x.subAgencyCount })}</>}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    {x.needsReview && <StatusChip tone="attention">{t.ag.needsReview}</StatusChip>}
                    <StatusChip tone={STATUS_TONE[x.status]}>{t.ag.status[x.status]}</StatusChip>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
