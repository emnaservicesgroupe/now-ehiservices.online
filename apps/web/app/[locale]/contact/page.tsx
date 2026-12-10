import { PageHeader } from "@/components/info-page";
import { InquiryForm } from "@/components/inquiry-form";
import { INTERESTS, fmt, type Interest } from "@/lib/content";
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
      <section className="mx-auto max-w-2xl px-4 py-12 sm:px-6">
        <InquiryForm locale={locale} d={d} initialInterest={interest} initialMessage={initialMessage} />
      </section>
    </>
  );
}
