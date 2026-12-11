"use client";
import { Suspense, useCallback, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { Alert, Button, Card, EmptyState, Skeleton } from "@globe-bridge/ui";
import { ArrowLeft } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { CandidateFields } from "@/components/candidate-fields";
import { draftPayload, toDraft, type Candidate, type Draft } from "@/lib/candidates";
import { CandidatePhoto } from "@/components/candidate-photo";
import { IFormPanel } from "@/components/iform-panel";
import { ApplicationsPanel } from "@/components/applications-panel";
import { CandidateDetails } from "@/components/candidate-details";
import { DuplicatesNotice } from "@/components/duplicates-notice";
import { CandidateEvents } from "@/components/candidate-events";
import { CandidateAssignment } from "@/components/candidate-assignment";
import { DocumentsPanel } from "@/components/documents-panel";

function Detail() {
  const { id } = useParams<{ id: string }>();
  const created = useSearchParams().get("created") === "1";
  const { t, date, f } = useI18n();
  const { can } = useAuth();
  const [c, setC] = useState<Candidate | null>(null);
  const [missing, setMissing] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [detailsTick, setDetailsTick] = useState(0); // bumps after contacts/passports change so duplicate matches refresh
  const [photoTick, setPhotoTick] = useState(0); // bumps when the photo changes so the I-Form checklist refreshes

  const load = useCallback(async () => {
    setError(null); setConflict(false);
    try {
      const x = await api<Candidate>(`/api/v1/candidates/${id}`);
      setC(x); setDraft(toDraft(x)); setMissing(false);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 422)) setMissing(true); else setError(errorMessage(t, e));
    }
  }, [id, t]);
  useEffect(() => { void load(); }, [load]);
  // A passport change updates the candidate's passport expiry (and version): take those, keep any unsaved edits.
  const refreshPassportExpiry = useCallback(async () => {
    try {
      const x = await api<Candidate>(`/api/v1/candidates/${id}`);
      setC(x); setDraft((d) => (d ? { ...d, passportExpiry: x.passportExpiry ?? "" } : toDraft(x)));
    } catch { /* the next save reports any problem */ }
  }, [id]);

  // A reassignment bumps the file's version: take the new version, keep any unsaved edits in the form.
  const refreshVersion = useCallback(async () => {
    try { setC(await api<Candidate>(`/api/v1/candidates/${id}`)); } catch { /* the next save reports any problem */ }
  }, [id]);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!c || !draft) return;
    setBusy(true); setError(null); setErrors({}); setSaved(false);
    try {
      const x = await api<Candidate>(`/api/v1/candidates/${c.id}`, { method: "PATCH", body: { version: c.version, ...draftPayload(draft) } });
      setC(x); setDraft(toDraft(x)); setSaved(true);
    } catch (err) {
      if (err instanceof ApiError && err.code === "conflict.version") setConflict(true);
      setError(errorMessage(t, err)); setErrors(fieldErrors(err));
    } finally { setBusy(false); }
  }

  if (missing) return <EmptyState title={t.errors["not_found"]!} action={<Link href="/candidates"><Button variant="secondary">{t.common.back}</Button></Link>} />;
  if (!c || !draft) {
    return error ? <Alert tone="danger">{error}</Alert> : <div className="space-y-3" role="status" aria-label={t.common.loading}><Skeleton className="h-8 w-64" /><Skeleton className="h-40" /></div>;
  }
  const canEdit = can("candidate:update") && !c.archivedAt;

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <Link href="/candidates" className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-navy-900 hover:underline"><ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden />{t.common.back}</Link>
      {created && <Alert tone="success">{f(t.cand.created_ok, { no: c.fileNo })}</Alert>}
      <div>
        <h1 className="text-2xl font-semibold text-navy-900">{c.givenNames} {c.familyName}</h1>
        <p className="mt-1 text-sm text-slate-600"><span className="ltr-iso font-mono">{c.fileNo}</span> · {date(c.createdAt)} · {t.cand.version} {c.version}</p>
      </div>
      {c.mergedInto && (
        <Alert tone="warning">
          <span data-testid="merged-notice">{t.dup.mergedNotice}</span>{" "}
          <Link href={`/candidates/${c.mergedInto}`} className="font-semibold underline">{t.dup.openSurvivor}</Link>
        </Alert>
      )}
      {!c.mergedInto && <DuplicatesNotice candidateId={c.id} refreshKey={`${c.version}:${detailsTick}`} />}
      <CandidateAssignment candidateId={c.id} refreshKey={String(c.version)} onChanged={refreshVersion} />
      <CandidatePhoto candidateId={c.id} name={`${c.givenNames} ${c.familyName}`} canUpload={canEdit} onChanged={() => setPhotoTick((n) => n + 1)} />
      <Card className="p-4 sm:p-6">
        <form onSubmit={save} className="space-y-4" noValidate>
          {error && (
            <Alert tone="danger">
              {error}{conflict && <> <button type="button" className="font-semibold underline" onClick={load}>{t.cand.reload}</button></>}
            </Alert>
          )}
          {saved && <Alert tone="success">{t.cand.saved}</Alert>}
          <CandidateFields value={draft} onChange={(d) => { setDraft(d); setSaved(false); }} errors={errors} disabled={!canEdit} />
          {canEdit && <div className="flex justify-end pt-2"><Button type="submit" loading={busy}>{t.common.save}</Button></div>}
        </form>
      </Card>
      <IFormPanel candidateId={c.id} refreshKey={`${c.version}:${photoTick}`} />
      <CandidateDetails candidateId={c.id} onPassportsChanged={refreshPassportExpiry} onChanged={() => setDetailsTick((n) => n + 1)} />
      {can("document:view") && <DocumentsPanel candidateId={c.id} canUpload={can("document:upload")} canReview={can("document:review")} />}
      <CandidateEvents candidateId={c.id} canEdit={canEdit} />
      {can("application:view") && <ApplicationsPanel candidateId={c.id} />}
      <p className="text-xs text-slate-500">{t.cand.refNote}</p>
    </div>
  );
}

export default function CandidatePage() {
  return <Suspense><Detail /></Suspense>;
}
