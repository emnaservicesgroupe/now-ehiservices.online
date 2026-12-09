"use client";
import { Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Alert, Button, Card, EmptyState, Field, Input, Skeleton, StatusChip } from "@globe-bridge/ui";
import { ArrowLeft, Mail, Phone, Star, UserPlus } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { EmployerFields, type EmployerDraft } from "@/components/employer-fields";
import { countryName, statusTone, type Contact, type EmployerDetail } from "@/lib/employers";

const toDraft = (e: EmployerDetail): EmployerDraft => ({
  name: e.name, country: e.country, city: e.city ?? "", industry: e.industry ?? "", website: e.website ?? "",
  registrationNo: e.registrationNo ?? "", notes: e.notes ?? "", status: e.status,
});

/** A destructive action asks once more inline (no browser dialog), then runs. */
function ConfirmButton({ label, confirm, onConfirm, busy }: { label: string; confirm: string; onConfirm: () => void; busy?: boolean }) {
  const { t } = useI18n();
  const [asking, setAsking] = useState(false);
  if (!asking) return <Button type="button" variant="ghost" onClick={() => setAsking(true)}>{label}</Button>;
  return (
    <span className="inline-flex flex-wrap items-center gap-2" role="group" aria-label={confirm}>
      <span className="text-sm text-slate-700">{confirm}</span>
      <Button type="button" variant="danger" loading={busy} onClick={onConfirm}>{label}</Button>
      <Button type="button" variant="ghost" onClick={() => setAsking(false)}>{t.common.cancel}</Button>
    </span>
  );
}

type ContactDraft = { fullName: string; roleTitle: string; email: string; phone: string; isPrimary: boolean };
const blankContact: ContactDraft = { fullName: "", roleTitle: "", email: "", phone: "", isPrimary: false };

function ContactForm({ initial, submitLabel, onSubmit, onCancel }: {
  initial: ContactDraft; submitLabel: string; onSubmit: (d: ContactDraft) => Promise<void>; onCancel: () => void;
}) {
  const { t } = useI18n();
  const [d, setD] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = (k: keyof ContactDraft) => (e: { target: { value: string } }) => setD({ ...d, [k]: e.target.value });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setErrors({});
    try { await onSubmit(d); } catch (err) {
      setError(errorMessage(t, err)); setErrors(fieldErrors(err));
    } finally { setBusy(false); }
  }
  return (
    <form onSubmit={submit} noValidate className="space-y-3 rounded-md border border-slate-200 bg-slate-50 p-3 sm:p-4">
      {error && <Alert tone="danger">{error}</Alert>}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t.emp.fullName} htmlFor="c-name" error={errors["fullName"]}><Input id="c-name" required maxLength={120} value={d.fullName} onChange={set("fullName")} aria-invalid={Boolean(errors["fullName"])} /></Field>
        <Field label={t.emp.roleTitle} htmlFor="c-role" error={errors["roleTitle"]}><Input id="c-role" maxLength={120} value={d.roleTitle} onChange={set("roleTitle")} /></Field>
        <Field label={t.emp.email} htmlFor="c-email" error={errors["email"]} hint={t.emp.reachHint}><Input id="c-email" type="email" dir="ltr" maxLength={254} value={d.email} onChange={set("email")} aria-invalid={Boolean(errors["email"])} /></Field>
        <Field label={t.emp.phone} htmlFor="c-phone" error={errors["phone"]}><Input id="c-phone" type="tel" dir="ltr" maxLength={24} value={d.phone} onChange={set("phone")} aria-invalid={Boolean(errors["phone"])} /></Field>
      </div>
      <label className="flex min-h-11 items-center gap-2 text-sm text-slate-800">
        <input type="checkbox" className="size-4" checked={d.isPrimary} onChange={(e) => setD({ ...d, isPrimary: e.target.checked })} />{t.emp.primary}
      </label>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" onClick={onCancel}>{t.common.cancel}</Button>
        <Button type="submit" loading={busy}>{submitLabel}</Button>
      </div>
    </form>
  );
}

function Detail() {
  const { id } = useParams<{ id: string }>();
  const created = useSearchParams().get("created") === "1";
  const router = useRouter();
  const { t, date, locale } = useI18n();
  const { can } = useAuth();
  const [e, setE] = useState<EmployerDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const [draft, setDraft] = useState<EmployerDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [contactError, setContactError] = useState<string | null>(null);
  const contactKey = useRef(crypto.randomUUID());

  const load = useCallback(async () => {
    setError(null); setConflict(false);
    try {
      const x = await api<EmployerDetail>(`/api/v1/employers/${id}`);
      setE(x); setDraft(toDraft(x)); setMissing(false);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 422)) setMissing(true); else setError(errorMessage(t, err));
    }
  }, [id, t]);
  useEffect(() => { void load(); }, [load]);

  const refreshContacts = async (msg: string) => {
    const x = await api<EmployerDetail>(`/api/v1/employers/${id}`);
    setE((prev) => (prev ? { ...prev, contacts: x.contacts } : x));
    setNotice(msg); setAdding(false); setEditing(null); setContactError(null);
  };

  async function save(ev: FormEvent) {
    ev.preventDefault();
    if (!e || !draft) return;
    setBusy(true); setError(null); setErrors({}); setNotice(null);
    try {
      const x = await api<EmployerDetail>(`/api/v1/employers/${e.id}`, { method: "PATCH", body: { version: e.version, ...draft } });
      setE({ ...x, contacts: e.contacts }); setNotice(t.emp.saved);
    } catch (err) {
      if (err instanceof ApiError && err.code === "conflict.version") setConflict(true);
      const fe = fieldErrors(err);
      if (err instanceof ApiError && err.code === "conflict.duplicate") fe["name"] = t.emp.duplicateHint;
      setError(errorMessage(t, err)); setErrors(fe);
    } finally { setBusy(false); }
  }

  async function archive() {
    if (!e) return;
    setBusy(true); setError(null);
    try {
      await api(`/api/v1/employers/${e.id}`, { method: "PATCH", body: { version: e.version, archived: true } });
      router.replace("/employers");
    } catch (err) {
      if (err instanceof ApiError && err.code === "conflict.version") setConflict(true);
      setError(errorMessage(t, err)); setBusy(false);
    }
  }

  const contactBody = (d: ContactDraft) => ({ fullName: d.fullName, roleTitle: d.roleTitle, email: d.email, phone: d.phone, isPrimary: d.isPrimary });
  const addContact = async (d: ContactDraft) => {
    await api(`/api/v1/employers/${id}/contacts`, { method: "POST", idempotencyKey: contactKey.current, body: contactBody(d) })
      .catch((err) => { if (err instanceof ApiError && err.status === 422) contactKey.current = crypto.randomUUID(); throw err; });
    contactKey.current = crypto.randomUUID();
    await refreshContacts(t.emp.contactAdded);
  };
  const patchContact = async (c: Contact, body: Record<string, unknown>, msg: string) => {
    setContactError(null);
    try {
      await api(`/api/v1/employers/${id}/contacts/${c.id}`, { method: "PATCH", body: { version: c.version, ...body } });
      await refreshContacts(msg);
    } catch (err) {
      setContactError(errorMessage(t, err));
      throw err;
    }
  };

  if (missing) return <EmptyState title={t.errors["not_found"]!} action={<Link href="/employers"><Button variant="secondary">{t.common.back}</Button></Link>} />;
  if (!e || !draft) {
    return error ? <Alert tone="danger">{error}</Alert> : <div className="space-y-3" role="status" aria-label={t.common.loading}><Skeleton className="h-8 w-64" /><Skeleton className="h-40" /></div>;
  }
  const canEdit = can("employer:update");

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <Link href="/employers" className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-navy-900 hover:underline"><ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden />{t.common.back}</Link>
      {created && <Alert tone="success">{t.emp.created_ok}</Alert>}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 dir="auto" className="text-2xl font-semibold text-navy-900">{e.name}</h1>
          <p className="mt-1 text-sm text-slate-600">{countryName(e.country, locale)}{e.city ? ` · ${e.city}` : ""} · {date(e.createdAt)} · {t.emp.version} {e.version}</p>
        </div>
        <StatusChip tone={statusTone(e.status)}>{t.emp.statuses[e.status]}</StatusChip>
      </div>
      {notice && <Alert tone="success">{notice}</Alert>}

      <Card className="p-4 sm:p-6">
        <h2 className="mb-4 text-lg font-semibold text-navy-900">{t.emp.details}</h2>
        <form onSubmit={save} className="space-y-4" noValidate>
          {error && (
            <Alert tone="danger">
              {error}{conflict && <> <button type="button" className="font-semibold underline" onClick={load}>{t.emp.reload}</button></>}
            </Alert>
          )}
          <EmployerFields value={draft} onChange={(d) => { setDraft(d); setNotice(null); }} errors={errors} disabled={!canEdit} />
          {canEdit && (
            <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:items-center sm:justify-between">
              <ConfirmButton label={t.emp.archive} confirm={t.emp.archiveConfirm} onConfirm={archive} busy={busy} />
              <Button type="submit" loading={busy}>{t.common.save}</Button>
            </div>
          )}
        </form>
      </Card>

      <Card className="p-4 sm:p-6">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold text-navy-900">{t.emp.contactsTitle}</h2>
          {canEdit && !adding && <Button variant="secondary" onClick={() => { setAdding(true); setEditing(null); setNotice(null); }}><UserPlus className="size-4" aria-hidden />{t.emp.addContact}</Button>}
        </div>
        {contactError && <div className="mb-3"><Alert tone="danger">{contactError}</Alert></div>}
        {adding && <div className="mb-4"><ContactForm initial={{ ...blankContact, isPrimary: e.contacts.length === 0 }} submitLabel={t.emp.addContact} onSubmit={addContact} onCancel={() => setAdding(false)} /></div>}
        {e.contacts.length === 0 && !adding ? (
          <EmptyState title={t.emp.noContacts} body={t.emp.noContactsBody} />
        ) : (
          <ul className="divide-y divide-slate-100">
            {e.contacts.map((c) => (
              <li key={c.id} className="py-3">
                {editing === c.id ? (
                  <ContactForm
                    initial={{ fullName: c.fullName, roleTitle: c.roleTitle ?? "", email: c.email ?? "", phone: c.phone ?? "", isPrimary: c.isPrimary }}
                    submitLabel={t.common.save}
                    onSubmit={(d) => patchContact(c, contactBody(d), t.emp.contactSaved)}
                    onCancel={() => setEditing(null)}
                  />
                ) : (
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-center gap-2 font-medium text-navy-900">
                        {c.fullName}
                        {c.isPrimary && <StatusChip tone="info"><Star className="sr-only" aria-hidden />{t.emp.primary}</StatusChip>}
                        {!c.verified && <span className="text-xs font-normal text-slate-500">{t.emp.unverified}</span>}
                      </p>
                      {c.roleTitle && <p className="text-sm text-slate-600">{c.roleTitle}</p>}
                      <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm">
                        {c.email && <a className="inline-flex items-center gap-1 text-navy-900 underline-offset-2 hover:underline" dir="ltr" href={`mailto:${c.email}`}><Mail className="size-4" aria-hidden />{c.email}</a>}
                        {c.phone && <a className="inline-flex items-center gap-1 text-navy-900 underline-offset-2 hover:underline" dir="ltr" href={`tel:${c.phone.replace(/[^0-9+]/g, "")}`}><Phone className="size-4" aria-hidden />{c.phone}</a>}
                      </p>
                    </div>
                    {canEdit && (
                      <div className="flex flex-wrap gap-1">
                        {!c.isPrimary && <Button type="button" variant="ghost" onClick={() => patchContact(c, { isPrimary: true }, t.emp.contactSaved).catch(() => undefined)}>{t.emp.makePrimary}</Button>}
                        <Button type="button" variant="ghost" onClick={() => { setEditing(c.id); setAdding(false); setNotice(null); }}>{t.cand.edit}</Button>
                        <ConfirmButton label={t.emp.remove} confirm={t.emp.removeConfirm} onConfirm={() => patchContact(c, { archived: true }, t.emp.contactRemoved).catch(() => undefined)} />
                      </div>
                    )}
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

export default function EmployerPage() {
  return <Suspense><Detail /></Suspense>;
}
