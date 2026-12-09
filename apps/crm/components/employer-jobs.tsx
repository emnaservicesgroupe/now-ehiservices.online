"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { Alert, Button, Card, EmptyState, Skeleton, StatusChip } from "@globe-bridge/ui";
import { Plus } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { jobTone, salaryText, type JobPage } from "@/lib/jobs";

/** The employer's job orders, on the employer page. */
export function EmployerJobs({ employerId, canAdd }: { employerId: string; canAdd: boolean }) {
  const { t, f, locale } = useI18n();
  const { can } = useAuth();
  const [page, setPage] = useState<JobPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!can("job:view")) return;
    api<JobPage>(`/api/v1/jobs?employerId=${employerId}&limit=50`).then(setPage).catch((e) => setError(errorMessage(t, e)));
  }, [employerId, t, can]);
  if (!can("job:view")) return null;
  return (
    <Card className="p-4 sm:p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold text-navy-900">{t.job.jobsTitle}</h2>
        {canAdd && can("job:create") && <Link href={`/jobs/new?employerId=${employerId}`}><Button variant="secondary"><Plus className="size-4" aria-hidden />{t.job.add}</Button></Link>}
      </div>
      {error ? <Alert tone="danger">{error}</Alert> : page === null ? <Skeleton className="h-16" /> : page.items.length === 0 ? (
        <EmptyState title={t.job.noJobs} body={t.job.noJobsBody} />
      ) : (
        <ul className="divide-y divide-slate-100">
          {page.items.map((j) => (
            <li key={j.id} className="flex flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between">
              <span className="min-w-0">
                <Link href={`/jobs/${j.id}`} dir="auto" className="font-medium text-navy-900 hover:underline">{j.title}</Link>
                <span className="block text-sm text-slate-600">
                  {[j.city, salaryText(j, locale), f(t.job.submittedCount, { n: j.submittedCount ?? 0 })].filter(Boolean).join(" · ")}
                </span>
              </span>
              <StatusChip tone={jobTone(j.publicationStatus)}>{t.job.statuses[j.publicationStatus]}</StatusChip>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
