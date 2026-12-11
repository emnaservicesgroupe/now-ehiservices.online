"use client";
import { useEffect, useId, useState, type FormEvent } from "react";
import { Alert, Button, Field, Input, Select } from "@globe-bridge/ui";
import { Copy, Mail, MessageCircle } from "lucide-react";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage, fieldErrors } from "@/lib/errors";
import type { Employer } from "@/lib/applications";
import { shareUrl, type CandidateShare } from "@/lib/shares";

/** Send the chosen candidates to one employer as a secret link that expires. E-mail and phone are hidden by default. */
export function ShareForm({ candidateIds, onDone }: { candidateIds: string[]; onDone: () => void }) {
  const { t } = useI18n();
  const uid = useId();
  const [employers, setEmployers] = useState<Employer[] | null>(null);
  const [f, setF] = useState({ employerId: "", hideContacts: true, days: "14", note: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [made, setMade] = useState<CandidateShare | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    api<{ items: Employer[] }>("/api/v1/employers?limit=200").then((r) => setEmployers(r.items.filter((e) => e.status === "active")))
      .catch((e) => { setError(errorMessage(t, e)); setEmployers([]); });
  }, [t]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const emp = employers?.find((x) => x.id === f.employerId);
    if (!emp) return;
    setBusy(true); setError(null); setErrors({});
    try {
      setMade(await api<CandidateShare>("/api/v1/candidate-shares", { method: "POST", body: {
        legalEntityId: emp.legalEntityId, employerId: emp.id, candidateIds, hideContacts: f.hideContacts, days: Number(f.days),
        ...(f.note.trim() ? { note: f.note.trim() } : {}),
      } }));
    } catch (err) { setError(errorMessage(t, err)); setErrors(fieldErrors(err)); } finally { setBusy(false); }
  }

  if (made?.token) {
    const url = shareUrl(made.token);
    const text = fmt(t.sh.message, { employer: made.employer.name, n: String(made.candidates.length), url });
    return (
      <div className="w-full space-y-2" data-testid="share-made">
        <Alert tone="success">{fmt(t.sh.made, { employer: made.employer.name })}</Alert>
        <p className="text-xs text-slate-700">{t.sh.onceNote}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Input readOnly value={url} dir="ltr" aria-label={t.sh.link} className="min-w-72 flex-1" data-testid="share-link" onFocus={(e) => e.currentTarget.select()} />
          <Button variant="secondary" onClick={() => { void navigator.clipboard?.writeText(url).then(() => setCopied(true)); }}>
            <Copy className="size-4" aria-hidden />{copied ? t.sh.copied : t.sh.copy}
          </Button>
          <a href={`https://wa.me/?text=${encodeURIComponent(text)}`} target="_blank" rel="noopener noreferrer"
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-300 px-3 text-sm font-medium text-navy-800 hover:bg-slate-50">
            <MessageCircle className="size-4" aria-hidden />{t.rd.whatsapp}
          </a>
          <a href={`mailto:?subject=${encodeURIComponent(fmt(t.sh.subject, { n: String(made.candidates.length) }))}&body=${encodeURIComponent(text)}`}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-300 px-3 text-sm font-medium text-navy-800 hover:bg-slate-50">
            <Mail className="size-4" aria-hidden />{t.rd.email}
          </a>
          <Button variant="ghost" onClick={onDone}>{t.sh.done}</Button>
        </div>
      </div>
    );
  }
  return (
    <form className="grid w-full gap-3 sm:grid-cols-4" onSubmit={submit} noValidate data-testid="share-form">
      <Field label={t.sh.employer} htmlFor={`${uid}-e`} error={errors["employerId"]}>
        <Select id={`${uid}-e`} value={f.employerId} onChange={(e) => setF({ ...f, employerId: e.target.value })}>
          <option value="">{t.common.none}</option>
          {(employers ?? []).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
        </Select>
      </Field>
      <Field label={t.sh.days} htmlFor={`${uid}-d`} error={errors["days"]}>
        <Select id={`${uid}-d`} value={f.days} onChange={(e) => setF({ ...f, days: e.target.value })}>
          {["3", "7", "14", "30", "60"].map((d) => <option key={d} value={d}>{fmt(t.sh.dayN, { n: d })}</option>)}
        </Select>
      </Field>
      <Field label={t.sh.note} htmlFor={`${uid}-n`}><Input id={`${uid}-n`} value={f.note} maxLength={500} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
      <label className="flex min-h-11 items-end gap-2 pb-2 text-sm text-slate-800">
        <input type="checkbox" className="size-4" checked={f.hideContacts} onChange={(e) => setF({ ...f, hideContacts: e.target.checked })} />{t.sh.hide}
      </label>
      {!f.hideContacts && <p className="text-xs text-amber-800 sm:col-span-4">{t.sh.showWarning}</p>}
      {error && <div className="sm:col-span-4"><Alert tone="danger">{error}</Alert></div>}
      <div className="flex gap-2 sm:col-span-4">
        <Button type="submit" loading={busy} disabled={!f.employerId}>{fmt(t.sh.create, { n: String(candidateIds.length) })}</Button>
        <Button variant="ghost" onClick={onDone}>{t.common.cancel}</Button>
      </div>
    </form>
  );
}
