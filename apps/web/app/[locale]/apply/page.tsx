import { PageHeader } from "@/components/info-page";
import { ApplicationForm } from "@/components/application-form";
import { dictFor, titled, type PageProps } from "@/lib/page";

export const generateMetadata = titled((d) => d.meta.applyTitle, "/apply");

export default async function Apply({ params }: PageProps) {
  const { locale, d } = await dictFor(params);
  return (
    <>
      <PageHeader title={d.apply.title} lead={d.apply.lead} />
      <section className="mx-auto max-w-3xl px-4 py-12 sm:px-6">
        <ApplicationForm locale={locale} d={d} />
      </section>
    </>
  );
}
