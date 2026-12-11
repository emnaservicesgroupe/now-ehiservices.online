"use client";
import { useEffect, useId, useState, type FormEvent } from "react";
import { Alert, Button, Field, Input, Select, StatusChip } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { REQ_DOC_KINDS, type ReqDocKind, type RequiredDoc } from "@/lib/required-docs";

/** The list of documents a service needs. Everyone with candidate access reads it; only the owner changes it. */
export function RequiredDocsEditor({ serviceId, isOwner }: { serviceId: string; isOwner: boolean }) {
  const { t } = useI18n();
  const uid = useId();
  const [items, setItems] = useState<RequiredDoc[] | null>(null);
  const [form, setForm] = useState({ label: "", docKind: "" as ReqDocKind | "", optional: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    api<{ items: RequiredDoc[] }>(`/api/v1/services/${serviceId}/required-documents`).then((r) => setItems(r.items)).catch((e) => setError(errorMessage(t, e)));
  }, [serviceId, t]);

  async function run(fn: () => Promise<{ items: RequiredDoc[] }>) {
    setBusy(true); setError(null); setErrors({});
    try { setItems((await fn()).items); return true; } catch (e) { setError(errorMessage(t, e)); setErrors(fieldErrors(e)); return false; } finally { setBusy(false); }
  }
  async function add(e: FormEvent) {
    e.preventDefault();
    const ok = await run(() => api(`/api/v1/services/${serviceId}/required-documents`, { method: "POST",
      body: { label: form.label.trim(), docKind: form.docKind || null, optional: form.optional, position: (items?.length ?? 0) + 1 } }));
    if (ok) setForm({ label: "", docKind: "", optional: false });
  }
  const toggle = (i: RequiredDoc) => run(() => api(`/api/v1/required-documents/${i.id}`, { method: "PATCH",
    body: { serviceId, label: i.label, docKind: i.docKind, optional: i.optional, position: i.position, active: !i.active } }));
  const defaults = () => run(() => api(`/api/v1/services/${serviceId}/required-documents/defaults`, { method: "POST", body: {} }));

  return (
    <div className="mt-3 rounded-lg bg-slate-50 p-3" data-testid="required-docs-editor">
      <h3 className="text-sm font-semibold text-navy-900">{t.rd.listTitle}</h3>
      <p className="text-xs text-slate-600">{t.rd.listIntro}</p>
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      {items && items.length === 0 && <p className="mt-2 text-sm text-slate-700">{t.rd.listEmpty}</p>}
      {items && items.length > 0 && (
        <ul className="mt-2 space-y-1 text-sm">
          {items.map((i) => (
            <li key={i.id} className="flex flex-wrap items-center justify-between gap-2" data-testid="required-doc-item" data-active={i.active ? "true" : "false"}>
              <span className={i.active ? "text-slate-800" : "text-slate-500 line-through"}>
                <bdi>{i.label}</bdi>
                <span className="text-xs text-slate-600"> · {i.docKind ? (i.docKind === "photo" ? t.rd.photo : t.docs.kinds[i.docKind] ?? i.docKind) : t.rd.handChecked}{i.optional ? ` · ${t.rd.optional}` : ""}</span>
              </span>
              {isOwner && <Button variant="ghost" loading={busy} onClick={() => void toggle(i)}>{i.active ? t.rd.remove : t.rd.restore}</Button>}
              {!isOwner && !i.active && <StatusChip tone="neutral">{t.rd.removed}</StatusChip>}
            </li>
          ))}
        </ul>
      )}
      {isOwner && (
        <>
          <div className="mt-2"><Button variant="ghost" loading={busy} onClick={() => void defaults()} data-testid="albania-defaults">{t.rd.useDefaults}</Button></div>
          <form className="mt-2 grid gap-3 sm:grid-cols-3" onSubmit={add} noValidate>
            <Field label={t.rd.label} htmlFor={`${uid}-l`} error={errors["label"]}><Input id={`${uid}-l`} value={form.label} maxLength={120} onChange={(e) => setForm({ ...form, label: e.target.value })} /></Field>
            <Field label={t.rd.matches} htmlFor={`${uid}-k`}>
              <Select id={`${uid}-k`} value={form.docKind} onChange={(e) => setForm({ ...form, docKind: e.target.value as ReqDocKind | "" })}>
                <option value="">{t.rd.handChecked}</option>
                {REQ_DOC_KINDS.map((k) => <option key={k} value={k}>{k === "photo" ? t.rd.photo : t.docs.kinds[k] ?? k}</option>)}
              </Select>
            </Field>
            <label className="flex min-h-11 items-end gap-2 pb-2 text-sm text-slate-800">
              <input type="checkbox" className="size-4" checked={form.optional} onChange={(e) => setForm({ ...form, optional: e.target.checked })} />{t.rd.optionalBox}
            </label>
            <div className="sm:col-span-3"><Button type="submit" loading={busy} disabled={form.label.trim().length < 2}>{t.rd.addItem}</Button></div>
          </form>
        </>
      )}
    </div>
  );
}
