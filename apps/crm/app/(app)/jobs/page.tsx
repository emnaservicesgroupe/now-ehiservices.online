"use client";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Alert, Button, Card, EmptyState, Input, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { Plus, Search } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { countryName } from "@/lib/employers";
import { jobTone, salaryText, type JobPage, type JobStatus } from "@/lib/jobs";

const STATUSES: JobStatus[] = ["draft", "published", "paused", "filled", "expired"];

function JobsView() {
  const { t, f, locale } = useI18n();
  const { can } = useAuth();
  const router = useRouter();
  const path = usePathname();
  const sp = useSearchParams();
  const status = (sp.get("status") ?? "") as JobStatus | "";
  const q = sp.get("q") ?? "";
  const [qInput, setQInput] = useState(q);
  const [items, setItems] = useState<JobPage["items"]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async (after: string | null) => {
    const my = ++seq.current;
    setLoading(true); setError(null);
    try {
      const qs = new URLSearchParams({ limit: "25", ...(status ? { status } : {}), ...(q ? { q } : {}), ...(after ? { cursor: after } : {}) });
      const page = await api<JobPage>(`/api/v1/jobs?${qs}`);
      if (my !== seq.current) return;
      setItems((prev) => (after ? [...prev, ...page.items] : page.items));
      setTotal(page.total); setCursor(page.nextCursor);
    } catch (e) {
      if (my === seq.current) setError(errorMessage(t, e));
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, [status, q, t]);
  useEffect(() => { void load(null); }, [load]);
  useEffect(() => { setQInput(q); }, [q]);

  const setParam = (k: string, v: string) => {
    const p = new URLSearchParams(sp.toString());
    if (v) p.set(k, v); else p.delete(k);
    router.replace(`${path}${p.size ? `?${p}` : ""}`);
  };
  const filtered = Boolean(status || q);
  const place = (j: JobPage["items"][number]) => `${countryName(j.country, locale)}${j.city ? ` · ${j.city}` : ""}`;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold text-navy-900">{t.job.title}</h1><p className="mt-1 text-sm text-slate-600">{t.job.subtitle}</p></div>
        {can("job:create") && <Link href="/jobs/new"><Button><Plus className="size-4" aria-hidden />{t.job.add}</Button></Link>}
      </div>

      <Card className="p-3 sm:p-4">
        <form role="search" className="flex flex-col gap-3 lg:flex-row" onSubmit={(e) => { e.preventDefault(); setParam("q", qInput.trim()); }}>
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" aria-hidden />
            <Input aria-label={t.common.search} placeholder={t.job.searchPh} value={qInput} onChange={(e) => setQInput(e.target.value)} className="ps-9" />
          </div>
          <Select aria-label={t.job.status} value={status} onChange={(e) => setParam("status", e.target.value)} className="lg:w-44">
            <option value="">{t.job.allStatuses}</option>
            {STATUSES.map((s) => <option key={s} value={s}>{t.job.statuses[s]}</option>)}
          </Select>
          <Button type="submit" variant="secondary">{t.common.search}</Button>
        </form>
        <p className="mt-3 text-sm text-slate-600" aria-live="polite">{total !== null && f(t.common.showing, { n: items.length, total })}</p>
      </Card>

      {error && <Alert tone="danger">{error} <button className="font-semibold underline" onClick={() => load(null)}>{t.common.retry}</button></Alert>}

      <Card className="overflow-hidden">
        {loading && items.length === 0 ? (
          <div className="space-y-3 p-4" role="status" aria-label={t.common.loading}>{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-10" />)}</div>
        ) : items.length === 0 && !error ? (
          <EmptyState title={filtered ? t.job.noResults : t.job.emptyTitle} body={filtered ? t.job.noResultsBody : t.job.emptyBody} />
        ) : (
          <>
            <table className="hidden w-full text-sm md:table">
              <thead className="bg-brand-50 text-start text-xs uppercase tracking-wide text-slate-600">
                <tr>{[t.job.jobTitle, t.job.employer, t.job.country, t.job.salary, t.job.status, t.app.title].map((h) => <th key={h} scope="col" className="px-4 py-3 text-start font-semibold">{h}</th>)}</tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {items.map((j) => (
                  <tr key={j.id} className="hover:bg-brand-50/60">
                    <td className="px-4 py-3"><Link href={`/jobs/${j.id}`} dir="auto" className="font-medium text-navy-900 underline-offset-2 hover:underline">{j.title}</Link></td>
                    <td className="px-4 py-3 text-slate-700" dir="auto">{j.employerName ?? t.common.none}</td>
                    <td className="px-4 py-3 text-slate-700">{place(j)}</td>
                    <td className="px-4 py-3 text-slate-700">{salaryText(j, locale) ?? t.common.none}</td>
                    <td className="px-4 py-3"><StatusChip tone={jobTone(j.publicationStatus)}>{t.job.statuses[j.publicationStatus]}</StatusChip></td>
                    <td className="px-4 py-3 text-slate-700">{f(t.job.submittedCount, { n: j.submittedCount ?? 0 })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ul className="divide-y divide-slate-100 md:hidden">
              {items.map((j) => (
                <li key={j.id}>
                  <Link href={`/jobs/${j.id}`} className="block px-4 py-3 active:bg-brand-50">
                    <span className="flex items-center justify-between gap-2"><span dir="auto" className="font-medium text-navy-900">{j.title}</span><StatusChip tone={jobTone(j.publicationStatus)}>{t.job.statuses[j.publicationStatus]}</StatusChip></span>
                    <span className="mt-0.5 block text-xs text-slate-600" dir="auto">{[j.employerName, place(j), salaryText(j, locale)].filter(Boolean).join(" · ")}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </>
        )}
        {cursor && <div className="border-t border-slate-100 p-3 text-center"><Button variant="secondary" loading={loading} onClick={() => load(cursor)}>{t.common.loadMore}</Button></div>}
      </Card>
    </div>
  );
}

export default function JobsPage() {
  return <Suspense><JobsView /></Suspense>;
}
