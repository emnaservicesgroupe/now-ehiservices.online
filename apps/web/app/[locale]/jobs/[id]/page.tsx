import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { ArrowLeft } from "lucide-react";
import { JobFacts } from "@/components/job-facts";
import { DICTS, isLocale } from "@/lib/content";
import { getJob, interestFor, jobTitle } from "@/lib/jobs";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ locale: string; id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale, id } = await params;
  if (!isLocale(locale)) return {};
  const j = await getJob(id).catch(() => null);
  if (!j) return { title: DICTS[locale].meta.jobsTitle, robots: { index: false } };
  return { title: jobTitle(j, locale), alternates: { canonical: `/${locale}/jobs/${id}`, languages: { en: `/en/jobs/${id}`, ar: `/ar/jobs/${id}` } } };
}

export default async function JobPage({ params }: Props) {
  const { locale, id } = await params;
  if (!isLocale(locale)) notFound();
  const d = DICTS[locale];
  const t = d.jobs;
  const j = await getJob(id); // closed, draft or unknown: all 404
  if (!j) notFound();
  const apply = `/${locale}/contact?${new URLSearchParams({ interest: interestFor(j), job: j.id })}`;

  return (
    <>
      <section className="bg-navy-900 text-white">
        <div className="mx-auto max-w-4xl px-4 py-10 sm:px-6 sm:py-14">
          <Link href={`/${locale}/jobs`} className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-navy-100 hover:text-white">
            <ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden />{t.back}
          </Link>
          <h1 className="mt-2 text-3xl font-semibold leading-tight sm:text-4xl" dir="auto">{jobTitle(j, locale)}</h1>
          <p className="mt-3 text-navy-100">{t.eligibility[j.eligibility]}</p>
        </div>
      </section>
      <section className="mx-auto grid max-w-4xl gap-8 px-4 py-10 sm:px-6 md:grid-cols-[1fr_18rem]">
        <div>
          {j.description && (
            <>
              <h2 className="text-xl font-semibold text-navy-900">{t.details}</h2>
              <div className="mt-3 whitespace-pre-line text-slate-700" dir="auto">{j.description}</div>
            </>
          )}
          <p className="mt-6 text-sm text-slate-600">{t.employerNote}</p>
          <p className="mt-4 text-xs text-slate-500">{t.disclaimer}</p>
        </div>
        <aside className="h-fit rounded-lg border border-slate-200 bg-white p-5">
          <h2 className="mb-3 font-semibold text-navy-900">{t.conditions}</h2>
          <JobFacts j={j} d={d} locale={locale} full />
          <Link href={apply} className="mt-5 inline-flex min-h-11 w-full items-center justify-center rounded-md bg-gold-500 px-4 text-sm font-semibold text-navy-900 hover:brightness-95">{t.apply}</Link>
        </aside>
      </section>
    </>
  );
}
