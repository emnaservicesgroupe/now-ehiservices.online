"use client";
import { LogoEditor, LogoImage } from "@/components/logo";
import { patch } from "@/lib/patch";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Alert, Button, Card, EmptyState, Field, Input, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { Plus, Search } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { newKey, type Employer } from "@/lib/applications";

type Entity = { id: string; name: string };

export default function EmployersPage() {
  const { t, f } = useI18n();
  const { can } = useAuth();
  const uid = useId();
  const [items, setItems] = useState<Employer[] | null>(null);
  const [logoFor, setLogoFor] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [entities, setEntities] = useState<Entity[]>([]);
  const [form, setForm] = useState({ legalEntityId: "", name: "", country: "" });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const intent = useRef(newKey());

  const load = useCallback(async (search: string) => {
    setError(null);
    try {
      const qs = new URLSearchParams({ limit: "200", ...(search ? { q: search } : {}) });
      const r = await api<{ items: Employer[]; total: number }>(`/api/v1/employers?${qs}`);
      setItems(r.items); setTotal(r.total);
    } catch (e) { setError(errorMessage(t, e)); setItems([]); }
  }, [t]);
  useEffect(() => { void load(""); }, [load]);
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
      await api<Employer>("/api/v1/employers", { method: "POST", idempotencyKey: intent.current, body: { legalEntityId: form.legalEntityId, name: form.name.trim(), ...(form.country.trim() ? { country: form.country.trim() } : {}) } });
      intent.current = newKey();
      setForm((x) => ({ ...x, name: "", country: "" })); setOk(t.emp.createdOk); setOpen(false);
      await load(q);
    } catch (err) {
      setError(errorMessage(t, err)); setErrors(fieldErrors(err));
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) intent.current = newKey();
    } finally { setBusy(false); }
  }

  async function toggle(x: Employer) {
    setError(null); setOk(null);
    try {
      await api<Employer>(`/api/v1/employers/${x.id}`, { method: "PATCH", body: { version: x.version, status: x.status === "active" ? "inactive" : "active" } });
      setOk(t.emp.updated); await load(q);
    } catch (err) { setError(errorMessage(t, err)); if (err instanceof ApiError && err.code === "conflict.version") await load(q); }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold text-navy-900">{t.emp.title}</h1><p className="mt-1 text-sm text-slate-600">{t.emp.subtitle}</p></div>
        {can("employer:create") && <Button onClick={() => setOpen((o) => !o)} aria-expanded={open}><Plus className="size-4" aria-hidden />{t.emp.add}</Button>}
      </div>

      {error && <Alert tone="danger">{error}</Alert>}
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}

      {open && (
        <Card className="p-4 sm:p-6">
          <form onSubmit={create} className="grid gap-3 sm:grid-cols-3" noValidate>
            <Field label={t.emp.name} htmlFor={`${uid}-n`} error={errors["name"]}><Input id={`${uid}-n`} value={form.name} onChange={(e) => setForm(patch({ name: e.target.value }))} maxLength={160} required /></Field>
            <Field label={t.emp.country} htmlFor={`${uid}-c`} error={errors["country"]}><Input id={`${uid}-c`} value={form.country} onChange={(e) => setForm(patch({ country: e.target.value }))} maxLength={80} /></Field>
            {entities.length > 1 && (
              <Field label={t.emp.entity} htmlFor={`${uid}-e`}><Select id={`${uid}-e`} value={form.legalEntityId} onChange={(e) => setForm(patch({ legalEntityId: e.target.value }))}>{entities.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select></Field>
            )}
            <div className="flex items-end justify-end sm:col-span-3"><Button type="submit" loading={busy} disabled={form.name.trim().length < 2 || !form.legalEntityId}>{t.emp.create}</Button></div>
          </form>
        </Card>
      )}

      <Card className="p-3 sm:p-4">
        <form role="search" className="relative" onSubmit={(e) => { e.preventDefault(); void load(q.trim()); }}>
          <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" aria-hidden />
          <Input aria-label={t.common.search} placeholder={t.emp.searchPh} value={q} onChange={(e) => setQ(e.target.value)} className="ps-9" />
        </form>
        <p className="mt-3 text-sm text-slate-600" aria-live="polite">{items && f(t.common.showing, { n: items.length, total })}</p>
      </Card>

      <Card className="overflow-hidden">
        {items === null ? (
          <div className="space-y-3 p-4" role="status" aria-label={t.common.loading}>{[0, 1, 2].map((i) => <Skeleton key={i} className="h-10" />)}</div>
        ) : items.length === 0 ? (
          <EmptyState title={q ? t.emp.none : t.emp.emptyTitle} body={q ? t.cand.noResultsBody : t.emp.emptyBody} />
        ) : (
          <ul className="divide-y divide-slate-100">
            {items.map((x) => (
              <li key={x.id} className="px-4 py-3" data-testid="employer">
                <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3"><LogoImage kind="employer" id={x.id} alt={`${t.lo.logoOf} ${x.name}`} className="h-8 max-w-[7rem]" /><div className="min-w-0"><p className="truncate font-medium text-navy-900">{x.name}</p><p className="text-xs text-slate-600">{x.country ?? t.common.none}</p></div></div>
                <div className="flex items-center gap-3">
                  <Button variant="ghost" size="sm" aria-expanded={logoFor === x.id} onClick={() => setLogoFor((v) => (v === x.id ? null : x.id))}>{t.lo.toggle}</Button>
                  <StatusChip tone={x.status === "active" ? "success" : "neutral"}>{x.status === "active" ? t.emp.active : t.emp.inactive}</StatusChip>
                  {can("employer:update") && <Button variant="ghost" size="sm" onClick={() => toggle(x)}>{x.status === "active" ? t.emp.deactivate : t.emp.activate}</Button>}
                </div>
                </div>
                {logoFor === x.id && <div className="mt-3"><LogoEditor kind="employer" id={x.id} name={x.name} canEdit={can("employer:update")} /></div>}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
