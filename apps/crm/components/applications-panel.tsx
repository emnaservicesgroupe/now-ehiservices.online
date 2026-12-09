"use client";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { Alert, Button, Card, EmptyState, Field, Input, Skeleton, StatusChip } from "@globe-bridge/ui";
import { Plus, Search, Star } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { ConfirmButton } from "@/components/confirm-button";
import { appTone, type AppPage, type Application, type JobPage } from "@/lib/jobs";

type CandidateHit = { id: string; fileNo: string; givenNames: string; familyName: string };
type Hit = { id: string; label: string; sub: string };

/**
 * Applications for one job (lists candidates) or one candidate (lists jobs), with the add-picker and the
 * status actions. Every rule (no duplicates, who may submit, open job) is enforced by the API/database;
 * this component only offers the actions that make sense and shows the server's answer.
 */
export function ApplicationsPanel({ mode, id, jobOpen = true }: { mode: "job" | "candidate"; id: string; jobOpen?: boolean }) {
  const { t, date } = useI18n();
  const { can } = useAuth();
  const [items, setItems] = useState<Application[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  // One idempotency key per picked target: a double click on "Add" can never create two applications.
  const keys = useRef(new Map<string, string>());

  const load = useCallback(async () => {
    try {
      const r = await api<AppPage>(`/api/v1/applications?${mode === "job" ? "jobId" : "candidateId"}=${id}&limit=100`);
      setItems(r.items);
    } catch (e) { setError(errorMessage(t, e)); }
  }, [mode, id, t]);
  useEffect(() => { void load(); }, [load]);

  async function search(e?: FormEvent) {
    e?.preventDefault();
    setSearching(true); setError(null);
    try {
      if (mode === "job") {
        const r = await api<{ items: CandidateHit[] }>(`/api/v1/candidates?limit=8${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ""}`);
        setHits(r.items.map((c) => ({ id: c.id, label: `${c.givenNames} ${c.familyName}`, sub: c.fileNo })));
      } else {
        const r = await api<JobPage>(`/api/v1/jobs?limit=8&status=published${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ""}`);
        setHits(r.items.map((j) => ({ id: j.id, label: j.title, sub: [j.employerName, j.city].filter(Boolean).join(" · ") })));
      }
    } catch (err) { setError(errorMessage(t, err)); } finally { setSearching(false); }
  }

  async function add(targetId: string) {
    const key = keys.current.get(targetId) ?? crypto.randomUUID();
    keys.current.set(targetId, key);
    setBusy(targetId); setError(null); setNotice(null);
    try {
      await api("/api/v1/applications", {
        method: "POST", idempotencyKey: key,
        body: mode === "job" ? { candidateId: targetId, jobId: id } : { candidateId: id, jobId: targetId },
      });
      setNotice(t.app.added); setPicking(false); setHits(null); setQ("");
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status !== 0) keys.current.delete(targetId); // refused, never stored
      setError(err instanceof ApiError && err.code === "conflict.duplicate" ? t.app.duplicate : errorMessage(t, err));
    } finally { setBusy(null); }
  }

  async function change(a: Application, body: Record<string, unknown>) {
    setBusy(a.id); setError(null); setNotice(null);
    try {
      await api(`/api/v1/applications/${a.id}`, { method: "PATCH", body: { version: a.version, ...body } });
      setNotice(t.app.updated); setRejecting(null); setReason("");
      await load();
    } catch (err) {
      setError(errorMessage(t, err));
      if (err instanceof ApiError && err.code === "conflict.version") await load();
    } finally { setBusy(null); }
  }

  const canCreate = can("application:create");
  const canUpdate = can("application:update");
  const canSubmit = can("application:submit");
  const name = (a: Application) => (a.candidate ? `${a.candidate.givenNames} ${a.candidate.familyName}` : t.app.hidden);

  return (
    <Card className="p-4 sm:p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold text-navy-900">{t.app.title}</h2>
        {canCreate && !picking && (mode === "candidate" || jobOpen) && (
          <Button variant="secondary" onClick={() => { setPicking(true); setNotice(null); void search(); }}>
            <Plus className="size-4" aria-hidden />{mode === "job" ? t.app.addCandidate : t.app.applyToJob}
          </Button>
        )}
      </div>
      {error && <div className="mb-3"><Alert tone="danger">{error}</Alert></div>}
      {notice && <div className="mb-3"><Alert tone="success">{notice}</Alert></div>}

      {picking && (
        <div className="mb-4 space-y-3 rounded-md border border-slate-200 bg-slate-50 p-3 sm:p-4">
          <form role="search" onSubmit={search} className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="flex-1">
              <Field label={mode === "job" ? t.app.findCandidate : t.app.findJob} htmlFor={`pick-${mode}`}>
                <Input id={`pick-${mode}`} value={q} onChange={(e) => setQ(e.target.value)} placeholder={mode === "job" ? t.app.searchCandidatePh : t.app.searchJobPh} />
              </Field>
            </div>
            <Button type="submit" variant="secondary" loading={searching}><Search className="size-4" aria-hidden />{t.common.search}</Button>
            <Button type="button" variant="ghost" onClick={() => { setPicking(false); setHits(null); }}>{t.common.cancel}</Button>
          </form>
          {hits && (hits.length === 0 ? <p className="text-sm text-slate-600">{t.app.noMatch}</p> : (
            <ul className="divide-y divide-slate-200" aria-label={mode === "job" ? t.app.findCandidate : t.app.findJob}>
              {hits.map((h) => {
                const already = items?.some((a) => (mode === "job" ? a.candidateId : a.jobId) === h.id);
                return (
                  <li key={h.id} className="flex items-center justify-between gap-2 py-2">
                    <span className="min-w-0"><span dir="auto" className="block font-medium text-navy-900">{h.label}</span><span dir="auto" className="block text-sm text-slate-600">{h.sub}</span></span>
                    <Button size="sm" variant="secondary" disabled={already} loading={busy === h.id} onClick={() => add(h.id)} aria-label={`${t.app.choose}: ${h.label}`}>{t.app.choose}</Button>
                  </li>
                );
              })}
            </ul>
          ))}
        </div>
      )}

      {items === null ? (
        <div role="status" aria-label={t.common.loading}><Skeleton className="h-16" /></div>
      ) : items.length === 0 ? (
        <EmptyState title={t.app.none} body={mode === "job" ? t.app.noneJob : t.app.noneCandidate} />
      ) : (
        <ul className="divide-y divide-slate-100">
          {items.map((a) => (
            <li key={a.id} className="py-3" data-testid="application">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 font-medium text-navy-900">
                    {mode === "job"
                      ? (a.candidate ? <Link dir="auto" className="hover:underline" href={`/candidates/${a.candidateId}`}>{name(a)}</Link> : <span>{name(a)}</span>)
                      : <Link dir="auto" className="hover:underline" href={`/jobs/${a.jobId}`}>{a.jobTitle ?? t.app.hidden}</Link>}
                    {a.isPrimary && <StatusChip tone="info"><Star className="sr-only" aria-hidden />{t.app.primary}</StatusChip>}
                  </p>
                  <p className="text-sm text-slate-600" dir="auto">
                    {mode === "job" ? a.candidate?.fileNo : a.employerName}
                  </p>
                  <p className="mt-1 flex flex-wrap items-center gap-2 text-sm">
                    <StatusChip tone={appTone(a)}>{t.app.statuses[a.status]}</StatusChip>
                    {a.status === "submitted" && <span className="text-slate-700">{t.app.responses[a.employerResponse]}</span>}
                    {a.submittedAt && <span className="text-slate-500">{t.app.submittedBy.replace("{date}", date(a.submittedAt))}</span>}
                  </p>
                  {a.decisionReason && <p className="mt-1 text-sm text-slate-700" dir="auto">{a.decisionReason}</p>}
                </div>
                {canUpdate && (
                  <div className="flex flex-wrap gap-1 sm:justify-end">
                    {a.status === "draft" && canSubmit && <ConfirmButton variant="primary" label={t.app.submit} confirm={t.app.submitConfirm} busy={busy === a.id} onConfirm={() => change(a, { status: "submitted" })} />}
                    {a.status === "draft" && <ConfirmButton label={t.app.cancel} confirm={t.app.cancelConfirm} onConfirm={() => change(a, { status: "cancelled" })} />}
                    {a.status === "submitted" && a.employerResponse === "awaiting" && rejecting !== a.id && (
                      <>
                        <Button size="sm" variant="secondary" loading={busy === a.id} onClick={() => change(a, { employerResponse: "accepted" })}>{t.app.accept}</Button>
                        <Button size="sm" variant="secondary" onClick={() => { setRejecting(a.id); setReason(""); }}>{t.app.reject}</Button>
                      </>
                    )}
                    {a.status === "submitted" && <ConfirmButton label={t.app.withdraw} confirm={t.app.withdrawConfirm} onConfirm={() => change(a, { status: "withdrawn" })} />}
                    {!a.isPrimary && (a.status === "draft" || a.status === "submitted") && (
                      <Button size="sm" variant="ghost" onClick={() => change(a, { isPrimary: true })}>{t.app.makePrimary}</Button>
                    )}
                  </div>
                )}
              </div>
              {rejecting === a.id && (
                <form className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end" onSubmit={(e) => { e.preventDefault(); void change(a, { employerResponse: "rejected", decisionReason: reason }); }}>
                  <div className="flex-1">
                    <Field label={t.app.reason} htmlFor={`reason-${a.id}`}>
                      <Input id={`reason-${a.id}`} required maxLength={1000} dir="auto" value={reason} onChange={(e) => setReason(e.target.value)} />
                    </Field>
                  </div>
                  <Button type="submit" variant="danger" disabled={!reason.trim()} loading={busy === a.id}>{t.app.saveReason}</Button>
                  <Button type="button" variant="ghost" onClick={() => setRejecting(null)}>{t.common.cancel}</Button>
                </form>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
