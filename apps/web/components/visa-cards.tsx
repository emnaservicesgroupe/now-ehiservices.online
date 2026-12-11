import Link from "next/link";
import { ArrowRight } from "lucide-react";
import type { Dict, Locale } from "@/lib/content";

/**
 * Destination cards for the visa services. Photos are the photo half of the company's own flyers (public/visas).
 * `compact` (home page): the whole card links to the destination on the visa page.
 * Full (visa page): text plus an "Enquire now" button that opens the contact form with the destination prefilled.
 */
export function VisaCards({ locale, d, compact = false }: { locale: Locale; d: Dict; compact?: boolean }) {
  if (compact) {
    return (
      <ul className="grid grid-cols-2 gap-4 md:grid-cols-5">
        {d.visas.items.map((v) => (
          <li key={v.id} data-testid="visa-card">
            <Link href={`/${locale}/visas#${v.id}`} className="group flex h-full flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-card transition hover:border-gold-500">
              {/* eslint-disable-next-line @next/next/no-img-element -- static asset under CSP img-src 'self' */}
              <img src={`/visas/${v.id}.webp`} alt="" width={715} height={720} loading="lazy" decoding="async" className="aspect-[4/3] w-full object-cover" />
              <span className="flex flex-1 flex-col p-3 sm:p-4">
                <span className="font-semibold text-navy-900 group-hover:underline">{v.title}</span>
                {v.badge && <span className="mt-1 self-start rounded bg-gold-100 px-2 py-0.5 text-xs font-semibold text-navy-900">{v.badge}</span>}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <ul className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
      {d.visas.items.map((v) => (
        <li key={v.id} id={v.id} className="scroll-mt-20" data-testid="visa-card">
          <article className="flex h-full flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-card">
            {/* eslint-disable-next-line @next/next/no-img-element -- static asset under CSP img-src 'self' */}
            <img src={`/visas/${v.id}.webp`} alt="" width={715} height={720} loading="lazy" decoding="async" className="aspect-[16/10] w-full object-cover" />
            <div className="flex flex-1 flex-col p-5">
              <h2 className="text-lg font-semibold text-navy-900">{v.title}</h2>
              {v.badge && <p className="mt-1 self-start rounded bg-gold-100 px-2 py-0.5 text-xs font-semibold text-navy-900">{v.badge}</p>}
              <p className="mt-2 flex-1 text-slate-700">{v.body}</p>
              <Link href={`/${locale}/contact?visa=${v.id}`} aria-label={`${d.visas.enquire}: ${v.title}`}
                className="mt-4 inline-flex min-h-11 items-center gap-1 self-start rounded-md bg-gold-500 px-4 text-sm font-semibold text-navy-900 transition hover:brightness-95">
                {d.visas.enquire}<ArrowRight className="size-4 rtl:-scale-x-100" aria-hidden />
              </Link>
            </div>
          </article>
        </li>
      ))}
    </ul>
  );
}
