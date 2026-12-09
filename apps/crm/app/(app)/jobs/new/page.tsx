"use client";
import { Suspense, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Alert, Button, Card, Field, Select } from "@globe-bridge/ui";
import { ArrowLeft } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { JobFields, emptyJob, toBody, type JobDraft } from "@/components/job-fields";
import type { EmployerPage } from "@/lib/employers";
import type { Job } from "@/lib/jobs";

function NewJob() {
  const { t } = useI18n();
  const router = useRouter();
  const preset = useSearchParams().get("employerId") ?? "";
  const [employers, setEmployers] = useState<EmployerPage["items"] | null>(null);
  const [employerId, setEmployerId] = useState(preset);
  const [draft, setDraft] = useState<JobDraft>(emptyJob());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const idemKey = useRef(crypto.randomUUID());

  useEffect(() => {
    api<EmployerPage>("/api/v1/employers?limit=100").then((r) => {
      setEmployers(r.items);
      const pre = r.items.find((e) => e.id === preset);
      if (pre) setDraft((d) => (d.country ? d : { ...d, country: pre.country }));
    }).catch((e) => setError(errorMessage(t, e)));
  }, [t, preset]);

  const back = preset ? `/employers/${preset}` : "/jobs";
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setErrors({});
    try {
      const x = await api<Job>("/api/v1/jobs", { method: "POST", idempotencyKey: idemKey.current, body: { employerId, ...toBody(draft, { forCreate: true }) } });
      router.replace(`/jobs/${x.id}?created=1`);
    } catch (err) {
      setError(errorMessage(t, err)); setErrors(fieldErrors(err));
      if (err instanceof ApiError && (err.status === 422 || err.status === 409 || err.status === 404)) idemKey.current = crypto.randomUUID();
    } finally { setBusy(false); }
  }

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <Link href={back} className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-navy-900 hover:underline"><ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden />{t.common.back}</Link>
      <h1 className="text-2xl font-semibold text-navy-900">{t.job.newTitle}</h1>
      <Card className="p-4 sm:p-6">
        <form onSubmit={submit} className="space-y-4" noValidate>
          {error && <Alert tone="danger">{error}</Alert>}
          <Field label={t.job.employer} htmlFor="job-employer" error={errors["employerId"]}>
            <Select id="job-employer" required value={employerId} onChange={(e) => {
              setEmployerId(e.target.value);
              const emp = employers?.find((x) => x.id === e.target.value);
              if (emp && !draft.country) setDraft({ ...draft, country: emp.country });
            }}>
              <option value="" disabled>{t.job.chooseEmployer}</option>
              {employers?.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </Select>
          </Field>
          <JobFields value={draft} onChange={setDraft} errors={errors} creating />
          <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
            <Link href={back}><Button variant="ghost" className="w-full sm:w-auto">{t.common.cancel}</Button></Link>
            <Button type="submit" loading={busy} disabled={!employerId} className="w-full sm:w-auto">{t.job.create}</Button>
          </div>
        </form>
      </Card>
    </div>
  );
}

export default function NewJobPage() {
  return <Suspense><NewJob /></Suspense>;
}
