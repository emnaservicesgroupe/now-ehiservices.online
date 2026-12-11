"use client";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Alert, Button, Field, Input, Select, StatusChip } from "@globe-bridge/ui";
import { api, apiBlob, apiUpload, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import {
  INTERVIEW_TONE, REVIEW_TONE, type EmployerDocument, type EmployerRequest, type Interview,
} from "@/lib/employer-requests";

const TIRANA = "Europe/Tirane";
const MAX_DOC = 8 * 1024 * 1024;

/** Interview time shown in Tirana time; when it was agreed in another zone, that local time is shown too. */
function useWhen() {
  const { t, f, locale, date } = useI18n();
  return (iv: Interview) => {
    const main = f(t.iv.when, { date: date(iv.startsAt), minutes: String(iv.durationMin) });
    if (iv.timezone === TIRANA) return main;
    const local = new Intl.DateTimeFormat(locale === "ar" ? "ar-u-nu-latn" : "en-GB", { timeStyle: "short", timeZone: iv.timezone }).format(new Date(iv.startsAt));
    return `${main} (${f(t.iv.inZone, { time: local, zone: t.iv.zones[iv.timezone] ?? iv.timezone })})`;
  };
}

function TimeFields({ id, local, setLocal, zone, setZone }: { id: string; local: string; setLocal: (v: string) => void; zone: string; setZone: (v: string) => void }) {
  const { t } = useI18n();
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label={t.iv.date} htmlFor={`${id}-at`}>
        <Input id={`${id}-at`} type="datetime-local" required value={local} onChange={(e) => setLocal(e.target.value)} />
      </Field>
      <Field label={t.iv.zone} htmlFor={`${id}-tz`}>
        <Select id={`${id}-tz`} value={zone} onChange={(e) => setZone(e.target.value)}>
          {Object.entries(t.iv.zones).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </Select>
      </Field>
    </div>
  );
}

function InterviewItem({ iv, onChanged }: { iv: Interview; onChanged: () => void }) {
  const { t, f, date } = useI18n();
  const { can, state } = useAuth();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const when = useWhen();
  const [mode, setMode] = useState<"" | "request_reschedule" | "cancel" | "no_show" | "reschedule">("");
  const [reason, setReason] = useState("");
  const [local, setLocal] = useState(iv.localStart);
  const [zone, setZone] = useState(iv.timezone);
  const [override, setOverride] = useState("");
  const [conflict, setConflict] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const started = new Date(iv.startsAt).getTime() <= Date.now();
  const live = iv.state === "proposed" || iv.state === "confirmed" || iv.state === "reschedule_requested";
  const manage = can("interview:manage");

  async function run(action: string, body: Record<string, unknown> = {}) {
    setBusy(true); setError(null);
    try {
      if (action === "reschedule") {
        await api(`/api/v1/interviews/${iv.id}/reschedule`, { method: "POST", body: { version: iv.version, localStart: local, timezone: zone, reason: reason.trim(), ...(override.trim() ? { overrideReason: override.trim() } : {}) } });
      } else {
        await api(`/api/v1/interviews/${iv.id}/state`, { method: "POST", body: { version: iv.version, action, ...body } });
      }
      setMode(""); setReason(""); setOverride(""); setConflict(null);
      onChanged();
    } catch (e) {
      if (e instanceof ApiError && e.code === "rule.interview_conflict") {
        const x = e.extra as { conflictEmployer?: string; conflictStartsAt?: string };
        setConflict(f(t.iv.conflict, { employer: x.conflictEmployer ?? "", date: x.conflictStartsAt ? date(x.conflictStartsAt) : "" }));
      } else setError(errorMessage(t, e));
      if (e instanceof ApiError && e.code === "conflict.version") onChanged();
    } finally { setBusy(false); }
  }
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(mode, mode === "reschedule" ? {} : { reason: reason.trim() });
  };

  return (
    <li className="rounded-md bg-slate-50 p-2" data-testid="interview">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-navy-900">{when(iv)} · {t.iv.methods[iv.method]}</p>
        <StatusChip tone={INTERVIEW_TONE[iv.state]}>{t.iv.states[iv.state]}</StatusChip>
      </div>
      <p className="text-sm text-slate-600">
        {iv.interviewer && <><bdi>{iv.interviewer}</bdi> · </>}
        {iv.place && <bdi className="break-all">{iv.place}</bdi>}
      </p>
      {iv.stateReason && <p className="text-sm text-slate-600">{t.iv.reason}: {iv.stateReason}</p>}
      {iv.conflictOverride && <p className="text-sm text-slate-600">{f(t.iv.exception, { reason: iv.conflictOverride })}</p>}
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      {manage && live && (mode ? (
        <form onSubmit={submit} className="mt-2 space-y-2">
          {mode === "reschedule" && <TimeFields id={`rs-${iv.id}`} local={local} setLocal={setLocal} zone={zone} setZone={setZone} />}
          <Field label={t.iv.reason} htmlFor={`ivr-${iv.id}`}>
            <Input id={`ivr-${iv.id}`} required minLength={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          {conflict && <Alert tone="warning">{conflict}</Alert>}
          {conflict && isOwner && (
            <Field label={t.iv.overrideReason} htmlFor={`ivo-${iv.id}`}>
              <Input id={`ivo-${iv.id}`} maxLength={500} value={override} onChange={(e) => setOverride(e.target.value)} />
            </Field>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant={mode === "cancel" ? "danger" : "primary"} loading={busy}>{t.iv.save}</Button>
            <Button type="button" variant="ghost" onClick={() => { setMode(""); setConflict(null); setError(null); }}>{t.common.cancel}</Button>
          </div>
        </form>
      ) : (
        <div className="mt-2 flex flex-wrap gap-2">
          {iv.state !== "confirmed" && iv.requestState === "approved" && !started && (
            <Button type="button" variant="primary" loading={busy} onClick={() => void run("confirm")}>{t.iv.confirm}</Button>
          )}
          {iv.state === "confirmed" && started && <>
            <Button type="button" variant="secondary" loading={busy} onClick={() => void run("complete")}>{t.iv.complete}</Button>
            <Button type="button" variant="secondary" onClick={() => setMode("no_show")}>{t.iv.noShow}</Button>
          </>}
          <Button type="button" variant="secondary" onClick={() => setMode("reschedule")}>{t.iv.reschedule}</Button>
          {iv.state !== "reschedule_requested" && <Button type="button" variant="secondary" onClick={() => setMode("request_reschedule")}>{t.iv.requestReschedule}</Button>}
          <Button type="button" variant="ghost" onClick={() => setMode("cancel")}>{t.iv.cancel}</Button>
        </div>
      ))}
    </li>
  );
}

export function RequestInterviews({ request }: { request: EmployerRequest }) {
  const { t, f, date } = useI18n();
  const { can } = useAuth();
  const [items, setItems] = useState<Interview[] | null>(null);
  const [open, setOpen] = useState(false);
  const [local, setLocal] = useState("");
  const [zone, setZone] = useState(TIRANA);
  const [duration, setDuration] = useState("30");
  const [method, setMethod] = useState("video");
  const [place, setPlace] = useState("");
  const [interviewer, setInterviewer] = useState("");
  const [override, setOverride] = useState("");
  const [conflict, setConflict] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { state } = useAuth();
  const isOwner = state.status === "authed" && state.me.isOwner;

  const load = useCallback(async () => {
    try { setItems((await api<{ items: Interview[] }>(`/api/v1/employer-requests/${request.id}/interviews`)).items); } catch { setItems([]); }
  }, [request.id]);
  useEffect(() => { void load(); }, [load, request.version, request.state]);

  const canPropose = can("interview:manage") && ["pending", "needs_info", "approved"].includes(request.state);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await api(`/api/v1/employer-requests/${request.id}/interviews`, {
        method: "POST",
        body: { localStart: local, timezone: zone, durationMin: Number(duration), method, ...(place.trim() ? { place: place.trim() } : {}),
                ...(interviewer.trim() ? { interviewer: interviewer.trim() } : {}), ...(override.trim() ? { overrideReason: override.trim() } : {}) },
      });
      setOpen(false); setLocal(""); setPlace(""); setOverride(""); setConflict(null);
      await load();
    } catch (e2) {
      if (e2 instanceof ApiError && e2.code === "rule.interview_conflict") {
        const x = e2.extra as { conflictEmployer?: string; conflictStartsAt?: string };
        setConflict(f(t.iv.conflict, { employer: x.conflictEmployer ?? "", date: x.conflictStartsAt ? date(x.conflictStartsAt) : "" }));
      } else setError(errorMessage(t, e2));
    } finally { setBusy(false); }
  }

  if (items === null) return null;
  if (items.length === 0 && !canPropose) return null;
  return (
    <section className="mt-3 border-t border-slate-100 pt-2" aria-labelledby={`iv-h-${request.id}`}>
      <h4 id={`iv-h-${request.id}`} className="text-sm font-semibold text-navy-900">{t.iv.title}</h4>
      {items.length === 0 ? <p className="text-sm text-slate-600">{t.iv.none}</p> : (
        <ul className="mt-1 space-y-2">{items.map((iv) => <InterviewItem key={iv.id} iv={iv} onChanged={() => void load()} />)}</ul>
      )}
      {canPropose && (open ? (
        <form onSubmit={submit} className="mt-2 space-y-2 rounded-md border border-slate-200 p-2">
          <p className="text-xs text-slate-600">{t.iv.proposeHint}</p>
          <TimeFields id={`pr-${request.id}`} local={local} setLocal={setLocal} zone={zone} setZone={setZone} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t.iv.duration} htmlFor={`pr-d-${request.id}`}>
              <Input id={`pr-d-${request.id}`} type="number" min={10} max={480} required value={duration} onChange={(e) => setDuration(e.target.value)} />
            </Field>
            <Field label={t.iv.method} htmlFor={`pr-m-${request.id}`}>
              <Select id={`pr-m-${request.id}`} value={method} onChange={(e) => setMethod(e.target.value)}>
                {Object.entries(t.iv.methods).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </Select>
            </Field>
            <Field label={t.iv.place} htmlFor={`pr-p-${request.id}`}>
              <Input id={`pr-p-${request.id}`} maxLength={500} value={place} onChange={(e) => setPlace(e.target.value)} />
            </Field>
            <Field label={t.iv.interviewer} htmlFor={`pr-i-${request.id}`}>
              <Input id={`pr-i-${request.id}`} maxLength={120} value={interviewer} onChange={(e) => setInterviewer(e.target.value)} />
            </Field>
          </div>
          {error && <Alert tone="danger">{error}</Alert>}
          {conflict && <Alert tone="warning">{conflict}</Alert>}
          {conflict && isOwner && (
            <Field label={t.iv.overrideReason} htmlFor={`pr-o-${request.id}`}>
              <Input id={`pr-o-${request.id}`} maxLength={500} value={override} onChange={(e) => setOverride(e.target.value)} />
            </Field>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" loading={busy}>{t.iv.propose}</Button>
            <Button type="button" variant="ghost" onClick={() => { setOpen(false); setConflict(null); setError(null); }}>{t.common.cancel}</Button>
          </div>
        </form>
      ) : (
        <div className="mt-2"><Button type="button" variant="secondary" onClick={() => setOpen(true)}>{t.iv.propose}</Button></div>
      ))}
    </section>
  );
}

function DocumentItem({ d, onChanged }: { d: EmployerDocument; onChanged: () => void }) {
  const { t, f, date } = useI18n();
  const { can } = useAuth();
  const [mode, setMode] = useState<"" | "reject" | "needs_replacement">("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function review(action: string, why?: string) {
    setBusy(true); setError(null);
    try {
      await api(`/api/v1/employer-documents/${d.id}/review`, { method: "POST", body: { action, ...(why ? { reason: why } : {}) } });
      setMode(""); setReason("");
      onChanged();
    } catch (e) { setError(errorMessage(t, e)); } finally { setBusy(false); }
  }
  async function download() {
    setError(null);
    try {
      const { blob, filename } = await apiBlob(`/api/v1/employer-documents/${d.id}/content`);
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = href; a.download = filename ?? d.fileName;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 10_000);
    } catch (e) { setError(errorMessage(t, e)); }
  }

  const blocked = d.scanState === "blocked";
  return (
    <li className="rounded-md bg-slate-50 p-2" data-testid="employer-document">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 text-sm font-medium text-navy-900">
          {t.edoc.kinds[d.kind]} · {f(t.edoc.version, { n: String(d.versionNo) })} · <bdi className="break-all">{d.fileName}</bdi>
        </p>
        {blocked ? <StatusChip tone="danger">{t.edoc.scanBlockedShort}</StatusChip>
          : <StatusChip tone={REVIEW_TONE[d.reviewState]}>{t.edoc.review[d.reviewState]}</StatusChip>}
      </div>
      <p className="text-xs text-slate-500">
        {d.uploadedVia === "portal" ? f(t.edoc.uploadedPortal, { date: date(d.uploadedAt) }) : f(t.edoc.uploaded, { by: d.uploadedByName, date: date(d.uploadedAt) })}
        {d.reviewedAt && d.reviewedByName && <> · {f(t.edoc.reviewed, { by: d.reviewedByName, date: date(d.reviewedAt) })}</>}
      </p>
      {blocked && <p className="text-sm text-red-800">{f(t.edoc.scanBlocked, { note: d.scanNote ?? "" })}</p>}
      {d.reviewReason && <p className="text-sm text-slate-600">{t.edoc.reason}: {d.reviewReason}</p>}
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      {mode ? (
        <form onSubmit={(e) => { e.preventDefault(); void review(mode, reason.trim()); }} className="mt-2 space-y-2">
          <Field label={t.edoc.reason} htmlFor={`dr-${d.id}`}>
            <Input id={`dr-${d.id}`} required minLength={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant={mode === "reject" ? "danger" : "primary"} loading={busy}>{mode === "reject" ? t.edoc.reject : t.edoc.needsReplacement}</Button>
            <Button type="button" variant="ghost" onClick={() => setMode("")}>{t.common.cancel}</Button>
          </div>
        </form>
      ) : !blocked && (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button type="button" variant="secondary" onClick={() => void download()}>{t.edoc.download}</Button>
          {can("employer_document:review") && d.reviewState === "pending" && <>
            <Button type="button" variant="primary" loading={busy} onClick={() => void review("accept")}>{t.edoc.accept}</Button>
            <Button type="button" variant="secondary" onClick={() => setMode("needs_replacement")}>{t.edoc.needsReplacement}</Button>
            <Button type="button" variant="ghost" onClick={() => setMode("reject")}>{t.edoc.reject}</Button>
          </>}
        </div>
      )}
    </li>
  );
}

export function RequestDocuments({ request }: { request: EmployerRequest }) {
  const { t } = useI18n();
  const { can } = useAuth();
  const [items, setItems] = useState<EmployerDocument[] | null>(null);
  const [kind, setKind] = useState("contract");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inputKey, setInputKey] = useState(0);

  const load = useCallback(async () => {
    try { setItems((await api<{ items: EmployerDocument[] }>(`/api/v1/employer-requests/${request.id}/documents`)).items); } catch { setItems([]); }
  }, [request.id]);
  useEffect(() => { void load(); }, [load, request.version, request.state]);

  const live = request.state === "approved" && !!request.access && !request.access.revokedAt;
  const canUpload = can("employer_document:upload") && live;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!file) return;
    if (file.size > MAX_DOC) { setError(t.edoc.tooLarge); return; }
    setBusy(true); setError(null);
    try {
      await apiUpload(`/api/v1/employer-requests/${request.id}/documents?kind=${kind}&fileName=${encodeURIComponent(file.name)}`, file, "application/octet-stream");
      setFile(null); setInputKey((k) => k + 1);
      await load();
    } catch (e2) {
      setError(e2 instanceof ApiError && e2.status === 413 ? t.edoc.tooLarge : errorMessage(t, e2));
    } finally { setBusy(false); }
  }

  if (items === null) return null;
  if (items.length === 0 && !live) return null;
  return (
    <section className="mt-3 border-t border-slate-100 pt-2" aria-labelledby={`doc-h-${request.id}`}>
      <h4 id={`doc-h-${request.id}`} className="text-sm font-semibold text-navy-900">{t.edoc.title}</h4>
      <p className="text-xs text-slate-600">{t.edoc.hint}</p>
      {items.length === 0 ? <p className="text-sm text-slate-600">{t.edoc.none}</p> : (
        <ul className="mt-1 space-y-2">{items.map((d) => <DocumentItem key={d.id} d={d} onChanged={() => void load()} />)}</ul>
      )}
      {canUpload && (
        <form onSubmit={submit} className="mt-2 flex flex-wrap items-end gap-3">
          <Field label={t.edoc.kind} htmlFor={`dk-${request.id}`}>
            <Select id={`dk-${request.id}`} value={kind} onChange={(e) => setKind(e.target.value)}>
              {Object.entries(t.edoc.kinds).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </Select>
          </Field>
          <Field label={t.edoc.file} htmlFor={`df-${request.id}`}>
            <input key={inputKey} id={`df-${request.id}`} type="file" accept="application/pdf,image/jpeg,image/png" required
              className="block min-h-11 text-sm" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </Field>
          <Button type="submit" loading={busy} disabled={!file}>{t.edoc.upload}</Button>
          {error && <div className="w-full"><Alert tone="danger">{error}</Alert></div>}
        </form>
      )}
    </section>
  );
}
