import { PageHeader } from "@/components/info-page";
import { InquiryForm } from "@/components/inquiry-form";
import { ContactDetails } from "@/components/contact-details";
import { INTERESTS, VISAS, fmt, type Interest, type Visa } from "@/lib/content";
import { getJob, jobTitle, place } from "@/lib/jobs";
import { dictFor, titled, type PageProps } from "@/lib/page";

export const generateMetadata = titled((d) => d.meta.contactTitle, "/contact");

export default async function Contact({ params, searchParams }: PageProps & { searchParams: Promise<{ interest?: string; job?: string; visa?: string }> }) {
  const { locale, d } = await dictFor(params);
  const sp = await searchParams;
  const q = sp.interest;
  const interest: Interest = (INTERESTS as readonly string[]).includes(q ?? "") ? (q as Interest) : "other";
  const job = sp.job ? await getJob(sp.job).catch(() => null) : null;
  const visa = (VISAS as readonly string[]).includes(sp.visa ?? "") ? d.visas.items.find((v) => v.id === (sp.visa as Visa)) : undefined;
  const initialMessage = job ? fmt(d.jobs.applyMessage, { title: jobTitle(job, locale), place: place(job, locale), ref: job.id.slice(0, 8) })
    : visa ? fmt(d.contact.visaMessage, { country: visa.title }) : "";
  return (
    <>
      <PageHeader title={d.contact.title} lead={d.contact.lead} />
      <section className="mx-auto grid max-w-5xl gap-10 px-4 py-12 sm:px-6 lg:grid-cols-[1fr_18rem]">
        <div className="min-w-0"><InquiryForm locale={locale} d={d} initialInterest={interest} initialMessage={initialMessage} /></div>
        <aside className="h-fit rounded-lg bg-brand-50 p-5" aria-labelledby="reach-title">
          <h2 id="reach-title" className="mb-4 text-base font-semibold text-navy-900">{d.reach.title}</h2>
          <ContactDetails d={d} />
        </aside>
      </section>
    </>
  );
}
