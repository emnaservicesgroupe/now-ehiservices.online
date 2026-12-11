import { Info } from "lucide-react";
import { PageHeader } from "@/components/info-page";
import { VisaCards } from "@/components/visa-cards";
import { dictFor, titled, type PageProps } from "@/lib/page";

export const generateMetadata = titled((d) => d.meta.visasTitle, "/visas");

export default async function Visas({ params }: PageProps) {
  const { locale, d } = await dictFor(params);
  return (
    <>
      <PageHeader title={d.visas.title} lead={d.visas.lead} />
      <section className="mx-auto max-w-6xl px-4 py-12 sm:px-6">
        <VisaCards locale={locale} d={d} />
        <p className="mt-8 flex gap-3 rounded-lg bg-brand-50 p-4 text-sm text-slate-800"><Info className="mt-0.5 size-5 shrink-0 text-navy-900" aria-hidden />{d.visas.note}</p>
      </section>
    </>
  );
}
