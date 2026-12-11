"use client";
import { patch } from "@/lib/patch";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { Alert, Button, Card, EmptyState, Field, Input, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { Star } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { ApplicationPrice } from "@/components/application-price";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import {
  ACCEPTED_OR_LATER, newKey, REASON_REQUIRED, STATUS_TONE,
  type ApplicationStatus, type Employer, type EmployerApplication, type HistoryEntry, type Job } from "@/lib/applications";

/** Fill {placeholders} with values wrapped in <bdi>, so a Latin name or a date never scrambles an Arabic sentence (and vice versa). */
const withBdi = (tpl: string, vars: Record<string, string>) =>
  tpl.split(/(\{\w+\})/).map((part, i) => {
    const m = /^\{(\w+)\}$/.exec(part);
    return m ? <bdi key={i}>{vars[m[1]!] ?? ""}</bdi> : part;
  });

const ALL_STATUSES = Object.keys(STATUS_TONE) as ApplicationStatus[];

export function StatusBadge({ status }: { status: ApplicationStatus }) {
  const { t } = useI18n();
  return <StatusChip tone={STATUS_TONE[status]}>{t.rec.statuses[status] ?? status}</StatusChip>;
}

/** Every change goes to the server first; the screen only shows a new status once the server has saved it. */
function ApplicationCard({ app, onChanged, onStale }: { app: EmployerApplication; onChanged: (a: EmployerApplication) => void; onStale: () => void }) {
  const { t, date } = useI18n();
  const { can, state } = useAuth();
  const uid = useId();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const [next, setNext] = useState<string>("");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [conflict, setConflict] = useState(false);
  const [ok, setOk] = useState<string | null>(null);
  const [correcting, setCorrecting] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[] | null>(null);

  const options = correcting ? ALL_STATUSES.filter((s) => s !== app.status) : app.nextStatuses;
  const needReason = correcting || REASON_REQUIRED.has(next);

  const loadHistory = useCallback(async () => {
    try { setHistory((await api<{ items: HistoryEntry[] }>(`/api/v1/applications/${app.id}/history`)).items); } catch { setHistory([]); }
  }, [app.id]);
  // The list changes after every successful status change, so keep an already opened history current.
  useEffect(() => { if (history) void loadHistory(); }, [app.version]); // eslint-disable-line react-hooks/exhaustive-deps

  async function run(e: FormEvent) {
    e.preventDefault();
    if (!next) return;
    setBusy(true); setError(null); setErrors({}); setConflict(false); setOk(null);
    try {
      const body = { version: app.version, status: next, ...(reason.trim() ? { reason: reason.trim() } : {}), ...(note.trim() ? { note: note.trim() } : {}) };
      const updated = await api<EmployerApplication>(`/api/v1/applications/${app.id}/${correcting ? "correct" : "transition"}`, { method: "POST", body });
      onChanged(updated);
      setNext(""); setReason(""); setNote(""); setCorrecting(false); setOk(t.rec.changedOk);
    } catch (err) {
      if (err instanceof ApiError && err.code === "conflict.version") setConflict(true);
      setError(errorMessage(t, err)); setErrors(fieldErrors(err));
    } finally { setBusy(false); }
  }

  async function makePrimary() {
    setBusy(true); setError(null); setOk(null);
    try { onChanged(await api<EmployerApplication>(`/api/v1/applications/${app.id}/primary`, { method: "POST", body: { version: app.version } })); }
    catch (err) { if (err instanceof ApiError && err.code === "conflict.version") setConflict(true); setError(errorMessage(t, err)); }
    finally { setBusy(false); }
  }

  const canChange = can("application:update");
  return (
    <li className="rounded-lg border border-slate-200 p-4" data-testid="application" data-status={app.status}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-base font-semibold text-navy-900">{app.employerName ?? "—"}</p>
          <p className="text-sm text-slate-700">{app.position}</p>
          <p className="mt-1 text-xs text-slate-600">{withBdi(t.rec.submittedBy, { name: app.submittedByName ?? "—", date: date(app.submittedAt) })} · {withBdi(t.rec.lastChange, { date: date(app.statusChangedAt) })}</p>
        </div>
        <div className="flex flex-col items-end gap-2">
          <StatusBadge status={app.status} />
          {app.isPrimary && <span className="inline-flex items-center gap-1 text-xs font-semibold text-gold-700" title={t.rec.primaryHint}><Star className="size-3.5" aria-hidden />{t.rec.primary}</span>}
        </div>
      </div>

      {error && (
        <div className="mt-3"><Alert tone="danger">{error}{conflict && <> <button type="button" className="font-semibold underline" onClick={onStale}>{t.rec.reload}</button></>}</Alert></div>
      )}
      {ok && <div className="mt-3" aria-live="polite"><Alert tone="success">{ok}</Alert></div>}

      {canChange && (options.length > 0 || isOwner) && (
        <form onSubmit={run} className="mt-3 grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end" noValidate>
          <div className="space-y-3">
            <Field label={correcting ? t.rec.correct : t.rec.changeTo} htmlFor={`${uid}-s`} error={errors["status"]}>
              <Select id={`${uid}-s`} value={next} onChange={(e) => setNext(e.target.value)}>
                <option value="">{t.common.none}</option>
                {options.map((s) => <option key={s} value={s}>{t.rec.statuses[s] ?? s}</option>)}
              </Select>
            </Field>
            {next && (
              <>
                {needReason && (
                  <Field label={t.rec.reason} htmlFor={`${uid}-r`} hint={correcting ? t.rec.correctHint : t.rec.reasonHint} error={errors["reason"]}>
                    <Input id={`${uid}-r`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} required />
                  </Field>
                )}
                <Field label={t.rec.note} htmlFor={`${uid}-n`}>
                  <Input id={`${uid}-n`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} />
                </Field>
              </>
            )}
          </div>
          <div className="flex gap-2">
            <Button type="submit" loading={busy} disabled={!next || (needReason && !reason.trim())}>{t.rec.apply}</Button>
          </div>
        </form>
      )}
      {canChange && options.length === 0 && !isOwner && <p className="mt-3 text-xs text-slate-600">{t.rec.noAllowed}</p>}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {ACCEPTED_OR_LATER.has(app.status) && !app.isPrimary && can("application:set_primary") && (
          <Button variant="secondary" onClick={makePrimary} loading={busy}>{t.rec.makePrimary}</Button>
        )}
        {isOwner && !correcting && <Button variant="ghost" onClick={() => { setCorrecting(true); setNext(""); }}>{t.rec.correct}</Button>}
        {isOwner && correcting && <Button variant="ghost" onClick={() => { setCorrecting(false); setNext(""); }}>{t.common.cancel}</Button>}
      </div>

      <details className="mt-3" data-testid="application-price-toggle">
        <summary className="min-h-11 cursor-pointer py-2 text-sm font-medium text-navy-900">{t.pr.card}</summary>
        <ApplicationPrice applicationId={app.id} />
      </details>
      <details className="mt-3" onToggle={(e) => { if ((e.currentTarget as HTMLDetailsElement).open && !history) void loadHistory(); }}>
        <summary className="min-h-11 cursor-pointer py-2 text-sm font-medium text-navy-900">{t.rec.history}</summary>
        {!history ? <Skeleton className="h-10" /> : (
          <ol className="space-y-2 border-s-2 border-slate-200 ps-4">
            {history.map((h) => (
              <li key={h.id} className="text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusChip tone={STATUS_TONE[h.to]}>{t.rec.statuses[h.to] ?? h.to}</StatusChip>
                  {h.kind === "correction" && <span className="text-xs font-semibold text-orange-800">{t.rec.correction}</span>}
                </div>
                <p className="mt-0.5 text-xs text-slate-600">
                  {h.kind === "created" ? `${t.rec.created} · ` : ""}<bdi>{h.changedByName ?? "—"}</bdi>{h.changedByOwner ? ` (${t.rec.byOwner})` : ""} · <bdi>{date(h.at)}</bdi>
                </p>
                {h.reason && <p className="text-xs text-slate-800">{t.rec.reason}: {h.reason}</p>}
                {h.note && <p className="text-xs text-slate-700">{h.note}</p>}
              </li>
            ))}
          </ol>
        )}
      </details>
    </li>
  );
}

export function ApplicationsPanel({ candidateId }: { candidateId: string }) {
  const { t } = useI18n();
  const { can } = useAuth();
  const uid = useId();
  const [items, setItems] = useState<EmployerApplication[] | null>(null);
  const [employers, setEmployers] = useState<Employer[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ employerId: "", position: "", jobId: "" });
  const [jobs, setJobs] = useState<Job[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [ok, setOk] = useState<string | null>(null);
  // One key per user intent: a double click or a retry after a network drop re-sends the SAME key, so the server creates one application.
  const intent = useRef(newKey());

  const load = useCallback(async () => {
    setError(null);
    try { setItems((await api<{ items: EmployerApplication[] }>(`/api/v1/candidates/${candidateId}/applications`)).items); }
    catch (e) { setError(errorMessage(t, e)); setItems([]); }
  }, [candidateId, t]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!can("application:create") || !can("employer:view")) return;
    api<{ items: Employer[] }>("/api/v1/employers?status=active&limit=200").then((r) => setEmployers(r.items)).catch(() => setEmployers([]));
  }, [can]);
  // Open jobs of the chosen employer; picking one fills the position with the job title.
  useEffect(() => {
    setJobs([]);
    if (!form.employerId || !can("job:view")) return;
    api<{ items: Job[] }>(`/api/v1/jobs?employerId=${form.employerId}&status=published&limit=200`).then((r) => setJobs(r.items)).catch(() => setJobs([]));
  }, [form.employerId, can]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setErrors({}); setOk(null);
    try {
      const created = await api<EmployerApplication>(`/api/v1/candidates/${candidateId}/applications`, {
        method: "POST", body: { employerId: form.employerId, position: form.position.trim(), ...(form.jobId ? { jobId: form.jobId } : {}) }, idempotencyKey: intent.current,
      });
      setItems((prev) => [created, ...(prev ?? [])]);
      setForm({ employerId: "", position: "", jobId: "" }); setOk(t.rec.submittedOk);
      intent.current = newKey();
    } catch (err) {
      setError(errorMessage(t, err)); setErrors(fieldErrors(err));
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) intent.current = newKey(); // a definite refusal: a corrected form is a new intent
    } finally { setBusy(false); }
  }

  const replace = (a: EmployerApplication) => setItems((prev) => (prev ?? []).map((x) => (x.id === a.id ? a : a.isPrimary ? { ...x, isPrimary: false } : x)));

  return (
    <Card className="p-4 sm:p-6" aria-labelledby={`${uid}-h`}>
      <h2 id={`${uid}-h`} className="text-lg font-semibold text-navy-900">{t.rec.title}</h2>
      {error && <div className="mt-3"><Alert tone="danger">{error}</Alert></div>}
      {ok && <div className="mt-3" aria-live="polite"><Alert tone="success">{ok}</Alert></div>}

      {items === null ? (
        <div className="mt-4 space-y-3" role="status" aria-label={t.common.loading}><Skeleton className="h-20" /></div>
      ) : items.length === 0 ? (
        <EmptyState title={t.rec.noneTitle} body={t.rec.noneBody} />
      ) : (
        <ul className="mt-4 space-y-3">{items.map((a) => <ApplicationCard key={a.id} app={a} onChanged={replace} onStale={load} />)}</ul>
      )}

      {can("application:create") && (
        <form onSubmit={submit} className="mt-6 space-y-3 border-t border-slate-200 pt-4" noValidate>
          <h3 className="text-base font-semibold text-navy-900">{t.rec.submitTitle}</h3>
          {employers.length === 0 ? (
            <p className="text-sm text-slate-700">{t.rec.noEmployers} {can("employer:create") && <Link className="font-semibold text-navy-900 underline" href="/employers">{t.rec.addEmployer}</Link>}</p>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t.rec.employer} htmlFor={`${uid}-e`} error={errors["employerId"]}>
                <Select id={`${uid}-e`} value={form.employerId} onChange={(e) => setForm(patch({ employerId: e.target.value, jobId: "" }))} required>
                  <option value="">{t.rec.chooseEmployer}</option>
                  {employers.map((x) => <option key={x.id} value={x.id}>{x.name}{x.country ? ` · ${x.country}` : ""}</option>)}
                </Select>
              </Field>
              {jobs.length > 0 && (
                <Field label={t.job.linkJob} htmlFor={`${uid}-j`} error={errors["jobId"]}>
                  <Select id={`${uid}-j`} value={form.jobId} onChange={(e) => {
                    const job = jobs.find((x) => x.id === e.target.value);
                    setForm({ ...form, jobId: e.target.value, position: job ? job.title : form.position });
                  }}>
                    <option value="">{t.job.noJob}</option>
                    {jobs.map((x) => <option key={x.id} value={x.id}>{x.title}{x.city ? ` · ${x.city}` : ""}</option>)}
                  </Select>
                </Field>
              )}
              <Field label={t.rec.position} htmlFor={`${uid}-p`} error={errors["position"]}>
                <Input id={`${uid}-p`} value={form.position} onChange={(e) => setForm(patch({ position: e.target.value }))} maxLength={120} required />
              </Field>
            </div>
          )}
          {employers.length > 0 && <div className="flex justify-end"><Button type="submit" loading={busy} disabled={!form.employerId || form.position.trim().length < 2}>{t.rec.submit}</Button></div>}
        </form>
      )}
    </Card>
  );
}
