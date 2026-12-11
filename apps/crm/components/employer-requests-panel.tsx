"use client";
import { patch } from "@/lib/patch";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Alert, Button, Card, Field, Input, Select, StatusChip } from "@globe-bridge/ui";
import { Handshake } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import type { Employer, Job } from "@/lib/applications";
import { AVAILABILITY_TONE, REQUEST_TONE, type Availability, type EmployerRequest, type RequestEvent } from "@/lib/employer-requests";
import { RequestDocuments, RequestInterviews } from "@/components/request-interviews-documents";

const OPEN = new Set(["pending", "needs_info"]);

/** One request: its state, reservation and access, and the actions this person may take on it. */
export function RequestCard({ r, onChanged, showCandidate = false }: { r: EmployerRequest; onChanged: () => void; showCandidate?: boolean }) {
  const { t, f, date } = useI18n();
  const { can, state } = useAuth();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const [mode, setMode] = useState<"" | "approve" | "reject" | "needs_info" | "withdraw" | "revoke" | "restore">("");
  const [reason, setReason] = useState("");
  const [days, setDays] = useState("14");
  const [fields, setFields] = useState<string[]>(["name", "professional"]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<RequestEvent[] | null>(null);

  const loadHistory = useCallback(async () => {
    try { setHistory((await api<{ items: RequestEvent[] }>(`/api/v1/employer-requests/${r.id}/history`)).items); } catch { setHistory([]); }
  }, [r.id]);
  useEffect(() => { if (history) void loadHistory(); }, [r.version, r.state]); // eslint-disable-line react-hooks/exhaustive-deps

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      if (mode === "revoke") await api(`/api/v1/employer-requests/${r.id}/revoke`, { method: "POST", body: { reason: reason.trim() || undefined } });
      else if (mode === "restore") await api(`/api/v1/employer-requests/${r.id}/restore`, { method: "POST", body: { reason: reason.trim() || undefined, reservationDays: Number(days) } });
      else await api(`/api/v1/employer-requests/${r.id}/decision`, {
        method: "POST",
        body: { version: r.version, action: mode, ...(reason.trim() ? { reason: reason.trim() } : {}), ...(mode === "approve" ? { reservationDays: Number(days), fields } : {}) },
      });
      setMode(""); setReason("");
      onChanged();
    } catch (e2) {
      if (e2 instanceof ApiError && e2.code === "rule.candidate_reserved") {
        const x = e2.extra as { reservedFor?: string; until?: string } | undefined;
        setError(f(t.req.reservedFor, { employer: x?.reservedFor ?? "", until: x?.until ? date(x.until) : "" }));
      } else setError(errorMessage(t, e2));
      if (e2 instanceof ApiError && e2.code === "conflict.version") onChanged();
    } finally { setBusy(false); }
  }

  const toggleField = (k: string) => setFields((prev) => (prev.includes(k) ? prev.filter((x) => x !== k) : [...prev, k]));
  const actions: { key: typeof mode; label: string; show: boolean }[] = [
    { key: "approve", label: t.req.approve, show: isOwner && OPEN.has(r.state) },
    { key: "needs_info", label: t.req.needsInfo, show: can("employer_request:update") && r.state === "pending" },
    { key: "reject", label: t.req.reject, show: isOwner && OPEN.has(r.state) },
    { key: "withdraw", label: t.req.withdraw, show: can("employer_request:update") && OPEN.has(r.state) },
    { key: "revoke", label: t.req.revoke, show: isOwner && r.state === "approved" },
    { key: "restore", label: t.req.restore, show: isOwner && r.state === "revoked" },
  ];

  return (
    <li className="rounded-md border border-slate-200 p-3" data-testid="employer-request">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-semibold text-navy-900"><bdi>{showCandidate ? `${r.candidate.name} · ${r.candidate.fileNo}` : r.employer.name}</bdi></p>
          <p className="text-sm text-slate-600">
            {showCandidate && <><bdi>{r.employer.name}</bdi> · </>}
            {r.job ? <bdi>{r.job.title}</bdi> : t.req.noJob} · {t.req.channels[r.channel] ?? r.channel}
            {r.contactName && <> · <bdi>{r.contactName}</bdi></>}
          </p>
        </div>
        <StatusChip tone={REQUEST_TONE[r.state]}>{t.req.states[r.state]}</StatusChip>
      </div>
      {r.comment && <p className="mt-2 whitespace-pre-wrap text-sm text-slate-800">{r.comment}</p>}
      {r.stateReason && <p className="mt-1 text-sm text-slate-600">{t.req.reason}: {r.stateReason}</p>}
      <p className="mt-1 text-xs text-slate-500">
        {f(t.req.created, { by: r.createdByName, date: date(r.createdAt) })}
        {r.decidedAt && r.decidedByName && <> · {f(t.req.decided, { by: r.decidedByName, date: date(r.decidedAt) })}</>}
      </p>
      {r.reservation && (
        <p className="mt-1 text-sm text-slate-700">
          {r.reservation.state === "active" ? f(t.req.reservedUntil, { date: date(r.reservation.endsAt) }) : t.req.reservationEnded[r.reservation.state]}
        </p>
      )}
      {r.access && (
        <p className="mt-1 text-sm text-slate-700">
          {r.access.revokedAt ? f(t.req.accessRevoked, { date: date(r.access.revokedAt) })
            : f(t.req.accessFields, { fields: r.access.fields.map((k) => t.req.fields[k] ?? k).join(", ") })}
        </p>
      )}

      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      {mode ? (
        <form onSubmit={submit} className="mt-3 space-y-3 rounded-md bg-slate-50 p-3">
          <p className="text-sm font-medium text-navy-900">{actions.find((a) => a.key === mode)?.label}{mode === "revoke" && ` — ${f(t.req.revokeWho, { employer: r.employer.name, candidate: r.candidate.name })}`}</p>
          {(mode === "approve" || mode === "restore") && (
            <Field label={t.req.days} htmlFor={`days-${r.id}`}>
              <Input id={`days-${r.id}`} type="number" min={1} max={180} required value={days} onChange={(e) => setDays(e.target.value)} className="w-32" />
            </Field>
          )}
          {mode === "approve" && (
            <fieldset>
              <legend className="text-sm font-medium text-slate-800">{t.req.share}</legend>
              <div className="mt-1 flex flex-wrap gap-3">
                {Object.entries(t.req.fields).map(([k, v]) => (
                  <label key={k} className="inline-flex min-h-11 items-center gap-2 text-sm">
                    <input type="checkbox" checked={fields.includes(k)} onChange={() => toggleField(k)} className="size-4" />{v}
                  </label>
                ))}
              </div>
              <p className="text-xs text-slate-500">{t.req.shareHint}</p>
            </fieldset>
          )}
          <Field label={mode === "approve" || mode === "restore" || mode === "revoke" ? t.req.reasonOptional : t.req.reason} htmlFor={`reason-${r.id}`}>
            <Input id={`reason-${r.id}`} maxLength={500} required={mode === "reject" || mode === "needs_info" || mode === "withdraw"} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant={mode === "revoke" || mode === "reject" ? "danger" : "primary"} loading={busy}>{t.req.confirm}</Button>
            <Button type="button" variant="ghost" onClick={() => { setMode(""); setError(null); }}>{t.common.cancel}</Button>
          </div>
        </form>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {actions.filter((a) => a.show).map((a) => (
            <Button key={a.key} type="button" variant={a.key === "approve" ? "primary" : "secondary"} onClick={() => { setMode(a.key); setError(null); }}>{a.label}</Button>
          ))}
          <details className="text-sm" onToggle={(e) => { if ((e.target as HTMLDetailsElement).open && !history) void loadHistory(); }}>
            <summary className="inline-flex min-h-11 cursor-pointer items-center text-slate-700">{t.req.history}</summary>
            <ul className="mt-1 space-y-1 text-slate-600" data-testid="request-history">
              {(history ?? []).map((h) => (
                <li key={h.id}>{date(h.at)} · {t.req.states[h.to as keyof typeof t.req.states] ?? h.to} · <bdi>{h.actor}</bdi>{h.reason ? ` · ${h.reason}` : ""}</li>
              ))}
            </ul>
          </details>
        </div>
      )}
      <RequestInterviews request={r} />
      <RequestDocuments request={r} />
    </li>
  );
}

/** On the candidate page: availability, every employer's request, and a form to record a new one. */
export function EmployerRequestsPanel({ candidateId }: { candidateId: string }) {
  const { t, f, date } = useI18n();
  const { can, state } = useAuth();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const [items, setItems] = useState<EmployerRequest[] | null>(null);
  const [avail, setAvail] = useState<Availability | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [employers, setEmployers] = useState<Employer[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [form, setForm] = useState({ employerId: "", jobId: "", contactName: "", channel: "email", comment: "" });
  const [busy, setBusy] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const [releaseReason, setReleaseReason] = useState("");

  const load = useCallback(async () => {
    try {
      const [r, a] = await Promise.all([
        api<{ items: EmployerRequest[] }>(`/api/v1/employer-requests?candidateId=${candidateId}`),
        api<Availability>(`/api/v1/candidates/${candidateId}/availability`),
      ]);
      setItems(r.items); setAvail(a);
    } catch (e) { setError(errorMessage(t, e)); }
  }, [candidateId, t]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!adding) return;
    api<{ items: Employer[] }>("/api/v1/employers?status=active&limit=200").then((r) => setEmployers(r.items)).catch(() => setEmployers([]));
  }, [adding]);
  useEffect(() => {
    if (!form.employerId) { setJobs([]); return; }
    api<{ items: Job[] }>(`/api/v1/jobs?employerId=${form.employerId}&limit=200`).then((r) => setJobs(r.items)).catch(() => setJobs([]));
  }, [form.employerId]);

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await api("/api/v1/employer-requests", { method: "POST", body: {
        candidateId, employerId: form.employerId, channel: form.channel,
        ...(form.jobId ? { jobId: form.jobId } : {}), ...(form.contactName.trim() ? { contactName: form.contactName.trim() } : {}),
        ...(form.comment.trim() ? { comment: form.comment.trim() } : {}),
      } });
      setAdding(false); setForm({ employerId: "", jobId: "", contactName: "", channel: "email", comment: "" });
      await load();
    } catch (e2) { setError(errorMessage(t, e2)); } finally { setBusy(false); }
  }

  async function release(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await api(`/api/v1/candidates/${candidateId}/reservation/release`, { method: "POST", body: { reason: releaseReason.trim() } });
      setReleasing(false); setReleaseReason(""); await load();
    } catch (e2) { setError(errorMessage(t, e2)); } finally { setBusy(false); }
  }

  if (!can("employer_request:view")) return null;
  return (
    <Card className="p-4" data-testid="employer-requests">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-lg font-semibold text-navy-900"><Handshake className="size-5" aria-hidden />{t.req.title}</h2>
        {avail && (
          <StatusChip tone={AVAILABILITY_TONE[avail.state]}>
            {avail.state === "reserved" ? f(t.req.reservedChip, { employer: avail.employerName ?? "", date: avail.until ? date(avail.until) : "" }) : t.req.availability[avail.state]}
          </StatusChip>
        )}
      </div>
      <p className="mt-1 text-sm text-slate-600">{t.req.subtitle}</p>
      {error && <div className="mt-3"><Alert tone="danger">{error}</Alert></div>}

      {isOwner && avail?.state === "reserved" && (releasing ? (
        <form onSubmit={release} className="mt-3 flex flex-wrap items-end gap-2">
          <Field label={t.req.releaseReason} htmlFor={`release-${candidateId}`}>
            <Input id={`release-${candidateId}`} required minLength={3} maxLength={500} value={releaseReason} onChange={(e) => setReleaseReason(e.target.value)} />
          </Field>
          <Button type="submit" loading={busy}>{t.req.confirm}</Button>
          <Button type="button" variant="ghost" onClick={() => setReleasing(false)}>{t.common.cancel}</Button>
        </form>
      ) : <div className="mt-3"><Button variant="secondary" onClick={() => setReleasing(true)}>{t.req.release}</Button></div>)}

      {items && items.length > 0 && (
        <ul className="mt-3 space-y-3">{items.map((r) => <RequestCard key={r.id} r={r} onChanged={() => void load()} />)}</ul>
      )}
      {items && items.length === 0 && <p className="mt-3 text-sm text-slate-500">{t.req.none}</p>}

      {can("employer_request:create") && (adding ? (
        <form onSubmit={create} className="mt-4 grid gap-3 sm:grid-cols-2">
          <Field label={t.req.employer} htmlFor="req-employer">
            <Select id="req-employer" required value={form.employerId} onChange={(e) => setForm(patch({ employerId: e.target.value, jobId: "" }))}>
              <option value="">{t.req.choose}</option>
              {employers.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </Select>
          </Field>
          <Field label={t.req.job} htmlFor="req-job">
            <Select id="req-job" value={form.jobId} onChange={(e) => setForm(patch({ jobId: e.target.value }))} disabled={!form.employerId}>
              <option value="">{t.req.noJob}</option>
              {jobs.map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}
            </Select>
          </Field>
          <Field label={t.req.contact} htmlFor="req-contact">
            <Input id="req-contact" maxLength={120} value={form.contactName} onChange={(e) => setForm(patch({ contactName: e.target.value }))} />
          </Field>
          <Field label={t.req.channel} htmlFor="req-channel">
            <Select id="req-channel" value={form.channel} onChange={(e) => setForm(patch({ channel: e.target.value }))}>
              {Object.entries(t.req.channels).filter(([k]) => k !== "portal").map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </Select>
          </Field>
          <div className="sm:col-span-2">
            <Field label={t.req.comment} htmlFor="req-comment">
              <Input id="req-comment" maxLength={1000} value={form.comment} onChange={(e) => setForm(patch({ comment: e.target.value }))} />
            </Field>
          </div>
          <div className="flex gap-2 sm:col-span-2">
            <Button type="submit" loading={busy}>{t.req.save}</Button>
            <Button type="button" variant="ghost" onClick={() => setAdding(false)}>{t.common.cancel}</Button>
          </div>
        </form>
      ) : <div className="mt-4"><Button variant="secondary" onClick={() => setAdding(true)}>{t.req.add}</Button></div>)}
    </Card>
  );
}
