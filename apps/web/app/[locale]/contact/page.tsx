import { PageHeader } from "@/components/info-page";
import { InquiryForm } from "@/components/inquiry-form";
import { INTERESTS, type Interest } from "@/lib/content";
import { dictFor, titled, type PageProps } from "@/lib/page";

export const generateMetadata = titled((d) => d.meta.contactTitle, "/contact");

export default async function Contact({ params, searchParams }: PageProps & { searchParams: Promise<{ interest?: string }> }) {
  const { locale, d } = await dictFor(params);
  const q = (await searchParams).interest;
  const interest: Interest = (INTERESTS as readonly string[]).includes(q ?? "") ? (q as Interest) : "other";
  return (
    <>
      <PageHeader title={d.contact.title} lead={d.contact.lead} />
      <section className="mx-auto max-w-2xl px-4 py-12 sm:px-6">
        <InquiryForm locale={locale} d={d} initialInterest={interest} />
      </section>
    </>
  );
}
