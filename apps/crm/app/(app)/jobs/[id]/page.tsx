"use client";
import { Suspense, useCallback, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Alert, Button, Card, EmptyState, Skeleton, StatusChip } from "@globe-bridge/ui";
import { ArrowLeft } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { countryName } from "@/lib/employers";
import { jobTone, salaryText, type Job } from "@/lib/jobs";
import { JobFields, jobToDraft, toBody, type JobDraft } from "@/components/job-fields";
import { ConfirmButton } from "@/components/confirm-button";
import { ApplicationsPanel } from "@/components/applications-panel";

function Detail() {
  const { id } = useParams<{ id: string }>();
  const created = useSearchParams().get("created") === "1";
  const router = useRouter();
  const { t, date, locale } = useI18n();
  const { can } = useAuth();
  const [job, setJob] = useState<Job | null>(null);
  const [draft, setDraft] = useState<JobDraft | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null); setConflict(false);
    try {
      const j = await api<Job>(`/api/v1/jobs/${id}`);
      setJob(j); setDraft(jobToDraft(j)); setMissing(false);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 422)) setMissing(true); else setError(errorMessage(t, err));
    }
  }, [id, t]);
  useEffect(() => { void load(); }, [load]);

  async function save(ev: FormEvent) {
    ev.preventDefault();
    if (!job || !draft) return;
    setBusy(true); setError(null); setErrors({}); setNotice(null);
    try {
      const j = await api<Job>(`/api/v1/jobs/${job.id}`, { method: "PATCH", body: { version: job.version, ...toBody(draft, { forCreate: false }) } });
      setJob({ ...j, employerName: job.employerName, submittedCount: job.submittedCount }); setDraft(jobToDraft(j)); setNotice(t.job.saved);
    } catch (err) {
      if (err instanceof ApiError && err.code === "conflict.version") setConflict(true);
      setError(errorMessage(t, err)); setErrors(fieldErrors(err));
    } finally { setBusy(false); }
  }

  async function archive() {
    if (!job) return;
    setBusy(true); setError(null);
    try {
      await api(`/api/v1/jobs/${job.id}`, { method: "PATCH", body: { version: job.version, archived: true } });
      router.replace(`/employers/${job.employerId}`);
    } catch (err) {
      if (err instanceof ApiError && err.code === "conflict.version") setConflict(true);
      setError(errorMessage(t, err)); setBusy(false);
    }
  }

  if (missing) return <EmptyState title={t.errors["not_found"]!} action={<Link href="/jobs"><Button variant="secondary">{t.common.back}</Button></Link>} />;
  if (!job || !draft) {
    return error ? <Alert tone="danger">{error}</Alert> : <div className="space-y-3" role="status" aria-label={t.common.loading}><Skeleton className="h-8 w-64" /><Skeleton className="h-40" /></div>;
  }
  const canEdit = can("job:update");
  const open = job.publicationStatus !== "filled" && job.publicationStatus !== "expired";

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <Link href="/jobs" className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-navy-900 hover:underline"><ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden />{t.common.back}</Link>
      {created && <Alert tone="success">{t.job.created_ok}</Alert>}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 dir="auto" className="text-2xl font-semibold text-navy-900">{job.title}</h1>
          {job.titleAr && <p dir="rtl" lang="ar" className="text-lg text-navy-900">{job.titleAr}</p>}
          <p className="mt-1 text-sm text-slate-600">
            <Link href={`/employers/${job.employerId}`} dir="auto" className="font-medium text-navy-900 hover:underline">{job.employerName ?? t.app.hidden}</Link>
            {" · "}{countryName(job.country, locale)}{job.city ? ` · ${job.city}` : ""}{salaryText(job, locale) ? ` · ${salaryText(job, locale)}` : ""} · {date(job.createdAt)}
          </p>
        </div>
        <StatusChip tone={jobTone(job.publicationStatus)}>{t.job.statuses[job.publicationStatus]}</StatusChip>
      </div>
      {notice && <Alert tone="success">{notice}</Alert>}

      <ApplicationsPanel key={`${job.id}-${job.version}`} mode="job" id={job.id} jobOpen={open} />

      <Card className="p-4 sm:p-6">
        <h2 className="mb-4 text-lg font-semibold text-navy-900">{t.job.details}</h2>
        <form onSubmit={save} className="space-y-4" noValidate>
          {error && (
            <Alert tone="danger">
              {error}{conflict && <> <button type="button" className="font-semibold underline" onClick={load}>{t.job.reload}</button></>}
            </Alert>
          )}
          <JobFields value={draft} onChange={(d) => { setDraft(d); setNotice(null); }} errors={errors} disabled={!canEdit} />
          {canEdit && (
            <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:items-center sm:justify-between">
              <ConfirmButton label={t.job.archive} confirm={t.job.archiveConfirm} onConfirm={archive} busy={busy} />
              <Button type="submit" loading={busy}>{t.common.save}</Button>
            </div>
          )}
        </form>
      </Card>
    </div>
  );
}

export default function JobPage() {
  return <Suspense><Detail /></Suspense>;
}
