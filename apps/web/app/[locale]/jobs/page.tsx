import Link from "next/link";
import { PageHeader } from "@/components/info-page";
import { JobFacts } from "@/components/job-facts";
import { fmt } from "@/lib/content";
import { countryName, jobCountries, jobTitle, listJobs } from "@/lib/jobs";
import { dictFor, titled, type PageProps } from "@/lib/page";

export const dynamic = "force-dynamic"; // the list changes whenever staff publish or close a job
export const generateMetadata = titled((d) => d.meta.jobsTitle, "/jobs");

type Search = { q?: string; country?: string; page?: string };

export default async function Jobs({ params, searchParams }: PageProps & { searchParams: Promise<Search> }) {
  const { locale, d } = await dictFor(params);
  const t = d.jobs;
  const sp = await searchParams;
  const q = (sp.q ?? "").trim().slice(0, 100);
  const country = /^[A-Za-z]{2}$/.test(sp.country ?? "") ? sp.country!.toUpperCase() : "";
  const page = Math.min(Math.max(Number.parseInt(sp.page ?? "1", 10) || 1, 1), 500);

  let data: Awaited<ReturnType<typeof listJobs>> = null;
  let countries: Array<{ country: string; count: number }> = [];
  let failed = false;
  try {
    [data, countries] = await Promise.all([listJobs({ q, country, page }), jobCountries().then((r) => r?.items ?? [])]);
  } catch { failed = true; }
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const href = (p: number) => `/${locale}/jobs?${new URLSearchParams({ ...(q ? { q } : {}), ...(country ? { country } : {}), ...(p > 1 ? { page: String(p) } : {}) })}`;

  return (
    <>
      <PageHeader title={t.title} lead={t.lead} />
      <section className="mx-auto max-w-6xl px-4 py-10 sm:px-6">
        <form role="search" method="get" action={`/${locale}/jobs`} className="flex flex-col gap-3 rounded-lg border border-slate-200 bg-white p-4 sm:flex-row sm:items-end">
          <label className="flex-1 text-sm font-medium text-slate-800">
            {t.searchLabel}
            <input name="q" defaultValue={q} maxLength={100} dir="auto"
              className="mt-1 block min-h-11 w-full rounded-md border border-slate-300 px-3 text-sm text-slate-900 focus:border-navy-900" />
          </label>
          <label className="text-sm font-medium text-slate-800 sm:w-56">
            {t.country}
            <select name="country" defaultValue={country} className="mt-1 block min-h-11 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900">
              <option value="">{t.allCountries}</option>
              {countries.map((c) => <option key={c.country} value={c.country}>{countryName(c.country, locale)} ({c.count})</option>)}
            </select>
          </label>
          <button type="submit" className="min-h-11 rounded-md bg-navy-900 px-5 text-sm font-semibold text-white hover:bg-navy-800">{t.search}</button>
        </form>

        {failed ? (
          <p role="alert" className="mt-8 rounded-md border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">{t.unavailable}</p>
        ) : !data || data.items.length === 0 ? (
          <div className="mt-8 rounded-lg border border-slate-200 bg-white p-8 text-center">
            <p className="font-semibold text-navy-900">{t.none}</p>
            <p className="mt-2 text-sm text-slate-600">{t.noneBody}</p>
            <Link href={`/${locale}/contact`} className="mt-4 inline-flex min-h-11 items-center rounded-md bg-gold-500 px-4 text-sm font-semibold text-navy-900">{t.noneCta}</Link>
          </div>
        ) : (
          <>
            <p className="mt-6 text-sm text-slate-600" aria-live="polite">{data.total === 1 ? t.result1 : fmt(t.results, { n: data.total })}</p>
            <ul className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {data.items.map((j) => (
                <li key={j.id} className="flex flex-col rounded-lg border border-slate-200 bg-white p-5" data-testid="public-job">
                  <h2 className="text-lg font-semibold text-navy-900" dir="auto">{jobTitle(j, locale)}</h2>
                  <p className="mt-1 text-xs font-medium text-slate-500">{t.eligibility[j.eligibility]}</p>
                  <div className="mt-3 flex-1"><JobFacts j={j} d={d} locale={locale} /></div>
                  <Link href={`/${locale}/jobs/${j.id}`} className="mt-4 inline-flex min-h-11 items-center justify-center rounded-md border border-navy-900 px-4 text-sm font-semibold text-navy-900 hover:bg-brand-50">
                    {t.view}<span className="sr-only">: {jobTitle(j, locale)}</span>
                  </Link>
                </li>
              ))}
            </ul>
            {pages > 1 && (
              <nav aria-label={fmt(t.pageOf, { p: page, n: pages })} className="mt-8 flex items-center justify-center gap-3 text-sm">
                {page > 1 && <Link rel="prev" href={href(page - 1)} className="min-h-11 rounded-md px-3 py-2.5 font-medium text-navy-900 hover:bg-brand-50">{t.prev}</Link>}
                <span className="text-slate-600">{fmt(t.pageOf, { p: page, n: pages })}</span>
                {page < pages && <Link rel="next" href={href(page + 1)} className="min-h-11 rounded-md px-3 py-2.5 font-medium text-navy-900 hover:bg-brand-50">{t.next}</Link>}
              </nav>
            )}
          </>
        )}
        <p className="mt-10 text-xs text-slate-500">{t.disclaimer}</p>
      </section>
    </>
  );
}
