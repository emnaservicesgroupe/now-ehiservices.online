"use client";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { Alert, Button, Card, Field, Input, Select, StatusChip } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import type { Employer } from "@/lib/applications";
import { DateInput } from "@/components/date-input";

type Method = "signed_form" | "recorded_call" | "written_message" | "in_person";
interface Consent {
  id: string; employer: { id: string; name: string }; givenOn: string; method: Method; sharePhoto: boolean; shareContacts: boolean;
  note: string | null; expiresOn: string | null; recordedAt: string; recordedByName: string;
  withdrawnAt: string | null; withdrawnByName: string | null; withdrawalReason: string | null; state: "live" | "expired" | "withdrawn";
}
const TONE = { live: "success", expired: "warning", withdrawn: "danger" } as const;
const METHODS: Method[] = ["signed_form", "recorded_call", "written_message", "in_person"];
const todayIso = () => new Date().toISOString().slice(0, 10);

/**
 * The candidate's recorded consent to share the profile with ONE employer (decision D-45). Without a live consent for that employer the
 * candidate cannot be put in a link; withdrawing it ends their presence on every live link of that employer at once.
 * The page never carries a passport or identity-document number, whatever is ticked here.
 */
export function ConsentPanel({ candidateId, canEdit }: { candidateId: string; canEdit: boolean }) {
  const { t } = useI18n();
  const uid = useId();
  const x = t.consent;
  const [items, setItems] = useState<Consent[] | null>(null);
  const [employers, setEmployers] = useState<Employer[]>([]);
  const [f, setF] = useState({ employerId: "", givenOn: todayIso(), method: "signed_form" as Method, sharePhoto: true, shareContacts: false, expiresOn: "", note: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [withdrawing, setWithdrawing] = useState<string | null>(null);
  const [reason, setReason] = useState("");

  const load = useCallback(async () => {
    try { setItems((await api<{ items: Consent[] }>(`/api/v1/candidates/${candidateId}/consents`)).items); }
    catch (e) { setError(errorMessage(t, e)); setItems([]); }
  }, [candidateId, t]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!canEdit) return;
    api<{ items: Employer[] }>("/api/v1/employers?limit=200").then((r) => setEmployers(r.items.filter((e) => e.status === "active"))).catch(() => setEmployers([]));
  }, [canEdit]);

  async function record(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setOk(null);
    try {
      await api(`/api/v1/candidates/${candidateId}/consents`, {
        method: "POST",
        body: { employerId: f.employerId, givenOn: f.givenOn, method: f.method, sharePhoto: f.sharePhoto, shareContacts: f.shareContacts,
                ...(f.expiresOn ? { expiresOn: f.expiresOn } : {}), ...(f.note.trim() ? { note: f.note.trim() } : {}) },
      });
      setOk(x.recorded); setF({ ...f, employerId: "", note: "", expiresOn: "" });
      await load();
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }

  async function withdraw(id: string) {
    setBusy(true); setError(null); setOk(null);
    try {
      await api(`/api/v1/candidates/${candidateId}/consents/${id}/withdraw`, { method: "POST", body: { reason: reason.trim() } });
      setOk(x.withdrawn); setWithdrawing(null); setReason("");
      await load();
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }

  return (
    <Card className="space-y-3 p-4 sm:p-6" data-testid="consent-panel">
      <div>
        <h2 className="text-lg font-semibold text-navy-900">{x.title}</h2>
        <p className="mt-1 text-sm text-slate-600">{x.intro}</p>
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {ok && <Alert tone="success"><span data-testid="consent-ok">{ok}</span></Alert>}
      {items === null ? <p className="text-sm text-slate-600" role="status">{t.common.loading}</p> : items.length === 0 ? (
        <p className="text-sm text-slate-700" data-testid="consent-none">{x.none}</p>
      ) : (
        <ul className="divide-y divide-slate-200" data-testid="consent-list">
          {items.map((c) => (
            <li key={c.id} className="space-y-1 py-3" data-testid="consent-row" data-state={c.state}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-slate-900">{c.employer.name}</span>
                <StatusChip tone={TONE[c.state]}>{x.state[c.state]}</StatusChip>
              </div>
              <p className="text-sm text-slate-700">
                {x.given} <bdi className="ltr-iso">{c.givenOn}</bdi> · {x.methods[c.method]} · {x.by} {c.recordedByName}
                {c.expiresOn && <> · {x.expires} <bdi className="ltr-iso">{c.expiresOn}</bdi></>}
              </p>
              <p className="text-sm text-slate-700">{x.scope}: {c.sharePhoto ? x.photoYes : x.photoNo} · {c.shareContacts ? x.contactsYes : x.contactsNo}</p>
              {c.note && <p className="text-sm text-slate-600">{c.note}</p>}
              {c.state === "withdrawn" && <p className="text-sm text-red-800">{x.withdrawnBy} {c.withdrawnByName}: {c.withdrawalReason}</p>}
              {canEdit && c.state !== "withdrawn" && (withdrawing === c.id ? (
                <div className="space-y-2 pt-1">
                  <Field label={x.reason} htmlFor={`${uid}-r-${c.id}`}>
                    <Input id={`${uid}-r-${c.id}`} value={reason} onChange={(e) => setReason(e.target.value)} data-testid="consent-reason" />
                  </Field>
                  <div className="flex gap-2">
                    <Button type="button" variant="danger" loading={busy} disabled={reason.trim().length < 3} onClick={() => withdraw(c.id)} data-testid="consent-withdraw-confirm">{x.withdrawConfirm}</Button>
                    <Button type="button" variant="secondary" onClick={() => { setWithdrawing(null); setReason(""); }}>{t.common.cancel}</Button>
                  </div>
                </div>
              ) : (
                <Button type="button" variant="secondary" onClick={() => { setWithdrawing(c.id); setReason(""); }} data-testid="consent-withdraw">{x.withdraw}</Button>
              ))}
            </li>
          ))}
        </ul>
      )}
      {canEdit && (
        <form onSubmit={record} className="space-y-3 border-t border-slate-200 pt-3" data-testid="consent-form">
          <h3 className="text-sm font-semibold text-slate-900">{x.recordTitle}</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={x.employer} htmlFor={`${uid}-emp`}>
              <Select id={`${uid}-emp`} value={f.employerId} onChange={(e) => setF({ ...f, employerId: e.target.value })} required data-testid="consent-employer">
                <option value="">—</option>
                {employers.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
              </Select>
            </Field>
            <Field label={x.method} htmlFor={`${uid}-m`}>
              <Select id={`${uid}-m`} value={f.method} onChange={(e) => setF({ ...f, method: e.target.value as Method })} data-testid="consent-method">
                {METHODS.map((m) => <option key={m} value={m}>{x.methods[m]}</option>)}
              </Select>
            </Field>
            <Field label={x.givenOn} htmlFor={`${uid}-d`}>
              <DateInput id={`${uid}-d`} max={todayIso()} value={f.givenOn} onChange={(e) => setF({ ...f, givenOn: e.target.value })} required data-testid="consent-date" />
            </Field>
            <Field label={x.expiresOn} htmlFor={`${uid}-x`}>
              <DateInput id={`${uid}-x`} min={todayIso()} value={f.expiresOn} onChange={(e) => setF({ ...f, expiresOn: e.target.value })} />
            </Field>
          </div>
          <fieldset className="space-y-1">
            <legend className="text-sm font-medium text-slate-800">{x.scope}</legend>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.sharePhoto} onChange={(e) => setF({ ...f, sharePhoto: e.target.checked })} /> {x.photoLabel}</label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.shareContacts} onChange={(e) => setF({ ...f, shareContacts: e.target.checked })} data-testid="consent-contacts" /> {x.contactsLabel}</label>
            <p className="text-xs text-slate-600">{x.noIdentity}</p>
          </fieldset>
          <Field label={x.note} htmlFor={`${uid}-n`}>
            <Input id={`${uid}-n`} value={f.note} maxLength={1000} onChange={(e) => setF({ ...f, note: e.target.value })} />
          </Field>
          <Button type="submit" loading={busy} disabled={!f.employerId} data-testid="consent-record">{x.record}</Button>
        </form>
      )}
    </Card>
  );
}
