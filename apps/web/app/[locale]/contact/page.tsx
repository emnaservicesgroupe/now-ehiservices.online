import Link from "next/link";
import { PageHeader } from "@/components/info-page";
import { InquiryForm } from "@/components/inquiry-form";
import { INTERESTS, fmt, type Interest } from "@/lib/content";
import { CONTACT, mailtoUrl, whatsappUrl } from "@/lib/contact";
import { getJob, jobTitle, place } from "@/lib/jobs";
import { dictFor, titled, type PageProps } from "@/lib/page";

export const generateMetadata = titled((d) => d.meta.contactTitle, "/contact");

export default async function Contact({ params, searchParams }: PageProps & { searchParams: Promise<{ interest?: string; job?: string }> }) {
  const { locale, d } = await dictFor(params);
  const sp = await searchParams;
  const q = sp.interest;
  const interest: Interest = (INTERESTS as readonly string[]).includes(q ?? "") ? (q as Interest) : "other";
  const job = sp.job ? await getJob(sp.job).catch(() => null) : null;
  const initialMessage = job ? fmt(d.jobs.applyMessage, { title: jobTitle(job, locale), place: place(job, locale), ref: job.id.slice(0, 8) }) : "";
  return (
    <>
      <PageHeader title={d.contact.title} lead={d.contact.lead} />
      <section aria-label={d.apply.cta} className="mx-auto max-w-2xl px-4 pt-10 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-navy-900/20 bg-white p-5">
          <p className="text-sm text-slate-800">{d.apply.ctaNote}</p>
          <Link href={`/${locale}/apply`} className="inline-flex min-h-11 items-center rounded-md bg-navy-900 px-4 py-2 text-sm font-medium text-white hover:bg-navy-700">{d.apply.cta}</Link>
        </div>
      </section>
      <section aria-labelledby="direct-contact" className="mx-auto max-w-2xl px-4 pt-10 sm:px-6">
        <div className="rounded-lg border border-slate-200 bg-brand-50 p-5">
          <h2 id="direct-contact" className="text-base font-semibold text-navy-900">{d.contact.directTitle}</h2>
          <p className="mt-1 text-sm text-slate-800">{d.contact.directLead}</p>
          <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="font-medium text-slate-800">{d.contact.whatsappLabel}</dt>
              <dd className="mt-1">
                <a href={whatsappUrl()} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center font-medium text-navy-900 underline underline-offset-2 hover:text-navy-700">
                  <span dir="ltr">{CONTACT.whatsappDisplay}</span><span className="sr-only"> — {d.contact.whatsappCta}</span>
                </a>
              </dd>
            </div>
            <div>
              <dt className="font-medium text-slate-800">{d.contact.emailLabel}</dt>
              <dd className="mt-1">
                <a href={mailtoUrl()} className="inline-flex min-h-11 items-center break-all font-medium text-navy-900 underline underline-offset-2 hover:text-navy-700"><span dir="ltr">{CONTACT.email}</span></a>
              </dd>
            </div>
          </dl>
        </div>
      </section>
      <section className="mx-auto max-w-2xl px-4 py-12 sm:px-6">
        <InquiryForm locale={locale} d={d} initialInterest={interest} initialMessage={initialMessage} />
      </section>
    </>
  );
}
