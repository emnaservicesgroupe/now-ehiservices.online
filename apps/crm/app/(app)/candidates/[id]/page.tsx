"use client";
import { flagEmoji } from "@/lib/flags";
import { Suspense, useCallback, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { Alert, Button, Card, EmptyState, Skeleton } from "@globe-bridge/ui";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { CandidateFields } from "@/components/candidate-fields";
import { draftPayload, toDraft, type Candidate, type Draft } from "@/lib/candidates";
import { CandidatePhoto } from "@/components/candidate-photo";
import { IFormPanel } from "@/components/iform-panel";
import { ApplicationsPanel } from "@/components/applications-panel";
import { EmployerRequestsPanel } from "@/components/employer-requests-panel";
import { CandidateAgency } from "@/components/candidate-agency";
import { ServiceOrdersPanel } from "@/components/service-orders-panel";
import { CandidateSource } from "@/components/candidate-source";
import { CandidateAgencyTerms } from "@/components/agency-deals";
import { CandidateDetails } from "@/components/candidate-details";
import { DuplicatesNotice } from "@/components/duplicates-notice";
import { CandidateEvents } from "@/components/candidate-events";
import { CandidateAssignment } from "@/components/candidate-assignment";
import { ResultsNav } from "@/components/results-nav";
import { DocumentsPanel } from "@/components/documents-panel";
import { CandidateTracking } from "@/components/candidate-tracking";
import { CandidatePortal } from "@/components/candidate-portal";
import { PassportReader } from "@/components/passport-reader";
import { ConsentPanel } from "@/components/consent-panel";
import { DocumentTextReader } from "@/components/document-text-reader";
import { SectionAnchor, SectionBar } from "@/components/section-bar";

function Detail() {
  const { id } = useParams<{ id: string }>();
  const created = useSearchParams().get("created") === "1";
  const { t, date, f } = useI18n();
  const { can } = useAuth();
  const [c, setC] = useState<Candidate | null>(null);
  const [missing, setMissing] = useState(false);
  const [agencyTick, setAgencyTick] = useState(0);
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

  // Fields filled from the passport's two lines: take the new version and those values, keep any other unsaved edits in the form.
  const takeApplied = useCallback((x: Candidate) => {
    setC(x);
    setDraft((d) => (d ? { ...d, sex: x.sex, dateOfBirth: x.dateOfBirth ?? "", nationality: x.nationality ?? "", passportExpiry: x.passportExpiry ?? "" } : toDraft(x)));
  }, []);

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
      <ResultsNav candidateId={c.id} dirty={JSON.stringify(draft) !== JSON.stringify(toDraft(c))} />
      {created && <Alert tone="success">{f(t.cand.created_ok, { no: c.fileNo })}</Alert>}
      <div>
        <h1 className="text-2xl font-semibold text-navy-900">{c.givenNames} {c.familyName}</h1>
        <p className="mt-1 text-sm text-slate-600"><span className="ltr-iso font-mono">{c.fileNo}</span> · {date(c.createdAt)} · {t.cand.version} {c.version}</p>
        {(c.nationality || c.destinationCountry) && (
          <p className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-700" data-testid="candidate-countries">
            {c.nationality && <span className="inline-flex items-center gap-1"><span className="text-slate-500">{t.person.nationality}:</span><span aria-hidden className="text-base leading-none">{flagEmoji(c.nationality)}</span>{t.person.countries[c.nationality] ?? c.nationality}</span>}
            {c.destinationCountry && <span className="inline-flex items-center gap-1"><span className="text-slate-500">{t.person.destination}:</span><span aria-hidden className="text-base leading-none">{flagEmoji(c.destinationCountry)}</span>{t.person.countries[c.destinationCountry] ?? c.destinationCountry}</span>}
          </p>
        )}
      </div>
      {c.mergedInto && (
        <Alert tone="warning">
          <span data-testid="merged-notice">{t.dup.mergedNotice}</span>{" "}
          <Link href={`/candidates/${c.mergedInto}`} className="font-semibold underline">{t.dup.openSurvivor}</Link>
        </Alert>
      )}
      <SectionBar label={t.cj.label} sections={[
        { id: "cj-profile", label: t.cj.profile }, { id: "cj-services", label: t.cj.services }, { id: "cj-contacts", label: t.cj.contacts },
        ...(can("document:view") ? [{ id: "cj-documents", label: t.cj.documents }] : []),
        { id: "cj-appointments", label: t.cj.appointments }, { id: "cj-consent", label: t.cj.consent }, { id: "cj-employers", label: t.cj.employers },
      ]} />
      {!c.mergedInto && <DuplicatesNotice candidateId={c.id} refreshKey={`${c.version}:${detailsTick}`} />}
      <SectionAnchor id="cj-profile" />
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
      {canEdit && <DocumentTextReader candidateId={c.id} />}
      {canEdit && <PassportReader candidateId={c.id} version={c.version} canEdit={canEdit} onApplied={takeApplied} />}
      <IFormPanel candidateId={c.id} refreshKey={`${c.version}:${photoTick}`} />
      <SectionAnchor id="cj-services" />
      <CandidateAgency candidateId={c.id} canEdit={canEdit} onChanged={() => setAgencyTick((n) => n + 1)} />
      <CandidateAgencyTerms key={agencyTick} candidateId={c.id} canEdit={canEdit} />
      <CandidateSource key={`s${agencyTick}`} candidateId={c.id} legalEntityId={c.legalEntityId} canEdit={canEdit} />
      <ServiceOrdersPanel candidateId={c.id} legalEntityId={c.legalEntityId} destinationCountry={c.destinationCountry} canEdit={canEdit} />
      <SectionAnchor id="cj-contacts" />
      <CandidateDetails candidateId={c.id} onPassportsChanged={refreshPassportExpiry} onChanged={() => setDetailsTick((n) => n + 1)} />
      {can("document:view") && <><SectionAnchor id="cj-documents" /><DocumentsPanel candidateId={c.id} canUpload={can("document:upload")} canReview={can("document:review")} /></>}
      <SectionAnchor id="cj-appointments" />
      <CandidateEvents candidateId={c.id} canEdit={canEdit} />
      <CandidateTracking candidateId={c.id} givenNames={c.givenNames} canEdit={canEdit} />
      <SectionAnchor id="cj-consent" />
      <ConsentPanel candidateId={c.id} canEdit={can("candidate:share") && !c.archivedAt} />
      <CandidatePortal candidateId={c.id} givenNames={c.givenNames} canEdit={canEdit} canDocuments={can("document:view")} />
      <SectionAnchor id="cj-employers" />
      <EmployerRequestsPanel candidateId={c.id} />
      {can("application:view") && <ApplicationsPanel candidateId={c.id} />}
      <p className="text-xs text-slate-500">{t.cand.refNote}</p>
    </div>
  );
}

export default function CandidatePage() {
  return <Suspense><Detail /></Suspense>;
}
