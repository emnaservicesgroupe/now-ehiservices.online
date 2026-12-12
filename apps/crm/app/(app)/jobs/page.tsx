"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Button, Card, EmptyState, Input, Select, Skeleton, StatusChip, type Tone } from "@globe-bridge/ui";
import { MapPin, Plus, Search, Users } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { APPROVAL_STATES, JOB_STATUSES, newKey, type ApprovalState, type Employer, type Job, type JobStatus } from "@/lib/applications";
import { JobForm, emptyJob, isLive, jobToDraft, toBody, type JobDraft } from "@/components/job-form";

const TONE: Record<JobStatus, Tone> = { draft: "neutral", published: "success", paused: "warning", filled: "done", expired: "neutral" };
const APPROVAL_TONE: Record<ApprovalState, Tone> = { draft: "neutral", in_review: "info", approved: "success" };

export default function JobsPage() {
  const { t, f } = useI18n();
  const { can, state: auth } = useAuth();
  const owner = auth.status === "authed" && auth.me.isOwner;
  const [items, setItems] = useState<Job[] | null>(null);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<"" | JobStatus>("");
  const [approval, setApproval] = useState<"" | ApprovalState>("");
  const [sendingBack, setSendingBack] = useState<string | null>(null);
  const [backNote, setBackNote] = useState("");
  const [employers, setEmployers] = useState<Employer[]>([]);
  const [editing, setEditing] = useState<Job | "new" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const intent = useRef(newKey());

  const load = useCallback(async (search: string, st: string, ap = "") => {
    setError(null);
    try {
      const qs = new URLSearchParams({ limit: "200", ...(search ? { q: search } : {}), ...(st ? { status: st } : {}), ...(ap ? { approval: ap } : {}) });
      const r = await api<{ items: Job[]; total: number }>(`/api/v1/jobs?${qs}`);
      setItems(r.items); setTotal(r.total);
    } catch (e) { setError(errorMessage(t, e)); setItems([]); }
  }, [t]);
  useEffect(() => {
    const fromUrl = new URLSearchParams(window.location.search).get("status") ?? "";
    const st = (["draft", "published", "paused", "filled", "expired"] as const).find((x) => x === fromUrl) ?? "";
    const fromAp = new URLSearchParams(window.location.search).get("approval") ?? "";
    const ap = APPROVAL_STATES.find((x) => x === fromAp) ?? "";
    setStatus(st); setApproval(ap);
    void load("", st, ap);
  }, [load]);
  useEffect(() => {
    if (editing !== "new" || employers.length) return;
    api<{ items: Employer[] }>("/api/v1/employers?limit=200").then((r) => setEmployers(r.items)).catch((e) => setError(errorMessage(t, e)));
  }, [editing, employers.length, t]);

  async function save(d: JobDraft) {
    setBusy(true); setError(null); setErrors({}); setOk(null);
    try {
      if (editing === "new") {
        await api<Job>("/api/v1/jobs", { method: "POST", idempotencyKey: intent.current, body: toBody(d, true) });
        intent.current = newKey(); setOk(t.job.createdOk);
      } else if (editing) {
        await api<Job>(`/api/v1/jobs/${editing.id}`, { method: "PATCH", body: { version: editing.version, ...toBody(d, false, isLive(editing)) } });
        setOk(t.job.savedOk);
      }
      setEditing(null); await load(q, status, approval);
    } catch (err) {
      setError(errorMessage(t, err)); setErrors(fieldErrors(err));
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) intent.current = newKey();
    } finally { setBusy(false); }
  }

  async function archive(j: Job) {
    setError(null); setOk(null);
    try { await api<Job>(`/api/v1/jobs/${j.id}`, { method: "PATCH", body: { version: j.version, archived: true } }); setOk(t.job.archived); setEditing(null); await load(q, status, approval); }
    catch (err) { setError(errorMessage(t, err)); }
  }

  async function review(j: Job, action: "submit" | "approve" | "return", note?: string) {
    setError(null); setOk(null);
    try {
      await api<Job>(`/api/v1/jobs/${j.id}/review`, { method: "POST", body: { version: j.version, action, ...(note ? { note } : {}) } });
      setOk(t.job.reviewedOk); setSendingBack(null); setBackNote(""); await load(q, status, approval);
    } catch (err) { setError(errorMessage(t, err)); }
  }

  const salary = (j: Job) => (j.salaryMin != null || j.salaryMax != null)
    ? `${[j.salaryMin, j.salaryMax].filter((v) => v != null).join(" – ")} ${j.currency ?? ""}`.trim() : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold text-navy-900">{t.job.title}</h1><p className="mt-1 text-sm text-slate-600">{t.job.subtitle}</p></div>
        {can("job:create") && <Button onClick={() => { setErrors({}); setEditing(editing === "new" ? null : "new"); }} aria-expanded={editing === "new"}><Plus className="size-4" aria-hidden />{t.job.add}</Button>}
      </div>

      {error && <Alert tone="danger">{error}</Alert>}
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}

      {editing === "new" && (
        <Card className="p-4 sm:p-6"><JobForm key="new" initial={emptyJob()} employers={employers} creating busy={busy} errors={errors} owner={owner} onSubmit={save} onCancel={() => setEditing(null)} /></Card>
      )}

      <Card className="p-3 sm:p-4">
        <form role="search" className="flex flex-col gap-3 sm:flex-row" onSubmit={(e) => { e.preventDefault(); void load(q.trim(), status, approval); }}>
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" aria-hidden />
            <Input aria-label={t.common.search} placeholder={t.job.searchPh} value={q} onChange={(e) => setQ(e.target.value)} className="ps-9" />
          </div>
          <Select aria-label={t.job.allStatuses} value={status} className="sm:w-48" onChange={(e) => { const v = e.target.value as "" | JobStatus; setStatus(v); void load(q.trim(), v, approval); }}>
            <option value="">{t.job.allStatuses}</option>
            {JOB_STATUSES.map((s) => <option key={s} value={s}>{t.job.statuses[s]}</option>)}
          </Select>
          <Select aria-label={t.job.allApprovals} value={approval} className="sm:w-48" onChange={(e) => { const v = e.target.value as "" | ApprovalState; setApproval(v); void load(q.trim(), status, v); }}>
            <option value="">{t.job.allApprovals}</option>
            {APPROVAL_STATES.map((s) => <option key={s} value={s}>{t.job.approvals[s]}</option>)}
          </Select>
        </form>
        <p className="mt-3 text-sm text-slate-600" aria-live="polite">{items && f(t.common.showing, { n: items.length, total })}</p>
      </Card>

      <Card className="overflow-hidden">
        {items === null ? (
          <div className="space-y-3 p-4" role="status" aria-label={t.common.loading}>{[0, 1, 2].map((i) => <Skeleton key={i} className="h-10" />)}</div>
        ) : items.length === 0 ? (
          <EmptyState title={q || status || approval ? t.job.none : t.job.emptyTitle} body={q || status || approval ? t.cand.noResultsBody : t.job.emptyBody} />
        ) : (
          <ul className="divide-y divide-slate-100">
            {items.map((j) => (
              <li key={j.id} className="px-4 py-3" data-testid="job">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-medium text-navy-900" dir="auto">{j.title}</p>
                    <p className="text-sm text-slate-700">{j.employerName ?? t.common.none}</p>
                    <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
                      <span className="inline-flex items-center gap-1"><MapPin className="size-3.5" aria-hidden />{[j.city, j.country].filter(Boolean).join(", ")}</span>
                      <span className="inline-flex items-center gap-1"><Users className="size-3.5" aria-hidden />{j.positions}</span>
                      {salary(j) && <span>{salary(j)}</span>}
                      <span>{f(t.job.applications, { n: j.applicationCount ?? 0 })}</span>
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <StatusChip tone={TONE[j.publicationStatus]}>{t.job.statuses[j.publicationStatus]}</StatusChip>
                    <StatusChip tone={APPROVAL_TONE[j.approvalState]}>{t.job.approvals[j.approvalState]}</StatusChip>
                    {can("job:update") && <Button variant="ghost" size="sm" aria-expanded={editing !== "new" && editing?.id === j.id}
                      onClick={() => { setErrors({}); setEditing(editing !== "new" && editing?.id === j.id ? null : j); }}>{t.job.edit}<span className="sr-only">: {j.title}</span></Button>}
                  </div>
                </div>
                {j.approvalState === "draft" && j.reviewNote && <p className="mt-2 text-sm text-amber-900" data-testid="job-return-note">{f(t.job.returnedNote, { note: j.reviewNote })}</p>}
                {(j.approvalState === "draft" && can("job:update") && j.publicationStatus === "draft") || (j.approvalState === "in_review" && can("job:approve")) ? (
                  <div className="mt-3 flex flex-wrap items-center gap-2" data-testid="job-review">
                    {j.approvalState === "draft" && <Button size="sm" variant="secondary" onClick={() => review(j, "submit")}>{t.job.sendReview}<span className="sr-only">: {j.title}</span></Button>}
                    {j.approvalState === "in_review" && <>
                      <Button size="sm" onClick={() => review(j, "approve")}>{t.job.approve}<span className="sr-only">: {j.title}</span></Button>
                      <Button size="sm" variant="ghost" aria-expanded={sendingBack === j.id} onClick={() => { setSendingBack(sendingBack === j.id ? null : j.id); setBackNote(""); }}>{t.job.sendBack}<span className="sr-only">: {j.title}</span></Button>
                    </>}
                  </div>
                ) : null}
                {sendingBack === j.id && (
                  <form className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end" onSubmit={(e) => { e.preventDefault(); void review(j, "return", backNote.trim()); }}>
                    <div className="flex-1"><label className="text-xs font-medium text-slate-700" htmlFor={`back-${j.id}`}>{t.job.sendBackNote}</label>
                      <Input id={`back-${j.id}`} value={backNote} onChange={(e) => setBackNote(e.target.value)} maxLength={500} required /></div>
                    <Button type="submit" size="sm" disabled={backNote.trim().length < 3}>{t.job.sendBackConfirm}</Button>
                  </form>
                )}
                {editing !== null && editing !== "new" && editing.id === j.id && (
                  <div className="mt-4 border-t border-slate-100 pt-4">
                    <JobForm key={`${j.id}-${j.version}`} initial={jobToDraft(j)} employers={employers} creating={false} busy={busy} errors={errors} job={j} owner={owner} onSubmit={save} onCancel={() => setEditing(null)} />
                    <div className="mt-3 flex justify-start"><Button variant="danger" size="sm" onClick={() => archive(j)}>{t.job.archive}</Button></div>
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
