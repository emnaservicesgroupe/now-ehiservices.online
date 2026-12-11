import Link from "next/link";
import { ArrowRight, ShieldAlert } from "lucide-react";
import { VisaCards } from "@/components/visa-cards";
import { dictFor, titled, type PageProps } from "@/lib/page";

export const generateMetadata = titled((d) => d.meta.homeTitle, "");

export default async function Home({ params }: PageProps) {
  const { locale, d } = await dictFor(params);
  const base = `/${locale}`;
  const h = d.home;
  return (
    <>
      {/* Hero */}
      <section className="relative overflow-hidden bg-navy-900 text-white">
        <svg aria-hidden viewBox="0 0 800 400" className="pointer-events-none absolute -end-24 top-0 h-full w-[56rem] max-w-none opacity-40 rtl:-scale-x-100">
          <circle cx="560" cy="200" r="190" fill="none" stroke="#bf9646" strokeOpacity=".45" />
          <circle cx="560" cy="200" r="130" fill="none" stroke="#eaf3fc" strokeOpacity=".18" />
          <path d="M120 290C300 120 520 120 700 290" fill="none" stroke="#bf9646" strokeWidth="3" strokeLinecap="round" />
          <path d="M160 300C320 170 500 170 660 300" fill="none" stroke="#eaf3fc" strokeOpacity=".35" strokeWidth="1.5" />
        </svg>
        <div className="relative mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-24">
          <p className="text-sm font-semibold tracking-wide text-gold-500">{h.eyebrow}</p>
          <h1 className="mt-3 max-w-3xl text-4xl font-semibold leading-tight sm:text-5xl">{h.title}</h1>
          <p className="mt-5 max-w-2xl text-lg text-navy-100">{h.lead}</p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row">
            <Link href={`${base}/contact`} className="inline-flex min-h-12 items-center justify-center gap-2 rounded-md bg-gold-500 px-6 font-semibold text-navy-900 transition hover:brightness-95">
              {h.ctaPrimary}<ArrowRight className="size-4 rtl:-scale-x-100" aria-hidden />
            </Link>
            <Link href={`${base}/services`} className="inline-flex min-h-12 items-center justify-center rounded-md border border-white/40 px-6 font-medium text-white transition hover:bg-white/10">{h.ctaSecondary}</Link>
          </div>
        </div>
      </section>

      {/* Services */}
      <section className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
        <h2 className="text-2xl font-semibold text-navy-900 sm:text-3xl">{h.servicesTitle}</h2>
        <p className="mt-2 max-w-2xl text-slate-700">{h.servicesLead}</p>
        <ul className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {d.services.items.map((s) => (
            <li key={s.id}>
              <Link href={`${base}/services#${s.id}`} className="group flex h-full flex-col rounded-lg border border-slate-200 p-5 shadow-card transition hover:border-gold-500">
                <h3 className="text-base font-semibold text-navy-900">{s.title}</h3>
                <p className="mt-2 line-clamp-3 flex-1 text-sm text-slate-700">{s.body}</p>
                <span className="mt-4 inline-flex items-center gap-1 text-sm font-medium text-navy-900">{d.services.cta}<ArrowRight className="size-4 transition group-hover:translate-x-0.5 rtl:-scale-x-100 rtl:group-hover:-translate-x-0.5" aria-hidden /></span>
              </Link>
            </li>
          ))}
        </ul>
      </section>

      {/* Brand pillars (from the company's sign) */}
      <section className="mx-auto grid max-w-6xl items-center gap-8 px-4 py-14 sm:px-6 lg:grid-cols-[1fr_1.1fr]">
        {/* eslint-disable-next-line @next/next/no-img-element -- static asset under CSP img-src 'self' */}
        <img src="/brand/sign.webp" alt={h.signAlt} width={900} height={900} loading="lazy" decoding="async" className="w-full rounded-lg shadow-card" />
        <div>
          <h2 className="text-2xl font-semibold text-navy-900 sm:text-3xl">{h.pillarsTitle}</h2>
          <p className="mt-2 text-slate-700">{h.pillarsLead}</p>
          <ul className="mt-6 grid gap-4 sm:grid-cols-2">
            {h.pillars.map((p) => (
              <li key={p.t} className="rounded-lg border border-slate-200 p-4 shadow-card">
                <h3 className="font-semibold text-navy-900">{p.t}</h3>
                <p className="text-xs font-semibold uppercase tracking-wide text-gold-700">{p.s}</p>
                <p className="mt-2 text-sm text-slate-700">{p.b}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* Visa destinations (from the company's flyers) */}
      <section className="bg-brand-50">
        <div className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
          <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
            <div><h2 className="text-2xl font-semibold text-navy-900 sm:text-3xl">{h.visasTitle}</h2><p className="mt-2 max-w-2xl text-slate-700">{h.visasLead}</p></div>
            <Link href={`${base}/visas`} className="inline-flex min-h-11 shrink-0 items-center gap-1 font-medium text-navy-900 underline decoration-gold-500 decoration-2 underline-offset-4">{h.visasCta}<ArrowRight className="size-4 rtl:-scale-x-100" aria-hidden /></Link>
          </div>
          <div className="mt-8"><VisaCards locale={locale} d={d} compact /></div>
        </div>
      </section>

      {/* Jobs */}
      <section className="mx-auto max-w-6xl px-4 pt-14 sm:px-6">
        <div className="flex flex-col items-start justify-between gap-4 rounded-lg border border-slate-200 p-6 shadow-card sm:flex-row sm:items-center">
          <div><h2 className="text-xl font-semibold text-navy-900">{h.jobsTitle}</h2><p className="mt-1 text-slate-700">{h.jobsBody}</p></div>
          <Link href={`${base}/jobs`} className="inline-flex min-h-12 shrink-0 items-center gap-2 rounded-md bg-navy-900 px-6 font-semibold text-white hover:bg-navy-800">{h.jobsCta}<ArrowRight className="size-4 rtl:-scale-x-100" aria-hidden /></Link>
        </div>
      </section>

      {/* Process */}
      <section>
        <div className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
          <h2 className="text-2xl font-semibold text-navy-900 sm:text-3xl">{h.stepsTitle}</h2>
          <p className="mt-2 max-w-2xl text-slate-700">{h.stepsLead}</p>
          <ol className="mt-8 grid gap-4 md:grid-cols-5">
            {h.steps.map((s, i) => (
              <li key={s.t} className="rounded-lg border border-slate-200 bg-white p-5 shadow-card">
                <span className="grid size-9 place-items-center rounded-full bg-navy-900 text-sm font-semibold text-white" aria-hidden>{i + 1}</span>
                <h3 className="mt-3 text-base font-semibold text-navy-900">{s.t}</h3>
                <p className="mt-1 text-sm text-slate-700">{s.b}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* Honesty notice */}
      <section className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
        <div className="flex gap-4 rounded-lg border border-gold-500 bg-gold-100 p-6">
          <ShieldAlert className="mt-0.5 size-6 shrink-0 text-gold-700" aria-hidden />
          <div><h2 className="text-lg font-semibold text-navy-900">{h.noticeTitle}</h2><p className="mt-1 text-slate-800">{h.notice}</p></div>
        </div>
      </section>

      {/* Audiences */}
      <section className="mx-auto max-w-6xl px-4 pb-14 sm:px-6">
        <h2 className="text-2xl font-semibold text-navy-900 sm:text-3xl">{h.audienceTitle}</h2>
        <ul className="mt-8 grid gap-4 md:grid-cols-3">
          {h.audiences.map((a) => (
            <li key={a.t}>
              <Link href={`${base}/${a.href}`} className="block h-full rounded-lg border border-slate-200 p-5 shadow-card transition hover:border-gold-500">
                <h3 className="text-base font-semibold text-navy-900">{a.t}</h3><p className="mt-1 text-sm text-slate-700">{a.b}</p>
              </Link>
            </li>
          ))}
        </ul>
      </section>

      {/* Closing CTA */}
      <section className="bg-navy-900 text-white">
        <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-5 px-4 py-12 sm:flex-row sm:items-center sm:px-6">
          <div><h2 className="text-2xl font-semibold">{h.closingTitle}</h2><p className="mt-1 text-navy-100">{h.closingBody}</p></div>
          <Link href={`${base}/contact`} className="inline-flex min-h-12 shrink-0 items-center rounded-md bg-gold-500 px-6 font-semibold text-navy-900 hover:brightness-95">{h.closingCta}</Link>
        </div>
      </section>
    </>
  );
}
