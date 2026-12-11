import Link from "next/link";
import { CheckCircle2, Info } from "lucide-react";
import { PageHeader } from "@/components/info-page";
import { dictFor, titled, type PageProps } from "@/lib/page";

export const generateMetadata = titled((d) => d.meta.servicesTitle, "/services");

export default async function Services({ params }: PageProps) {
  const { locale, d } = await dictFor(params);
  return (
    <>
      <PageHeader title={d.services.title} lead={d.services.lead} />
      <section className="mx-auto max-w-6xl px-4 py-12 sm:px-6">
        <ul className="grid gap-5 md:grid-cols-2">
          {d.services.items.map((s) => (
            <li key={s.id} id={s.id} className="flex flex-col rounded-lg border border-slate-200 p-6 shadow-card">
              <h2 className="text-lg font-semibold text-navy-900">{s.title}</h2>
              <p className="mt-2 flex-1 text-slate-700">{s.body}</p>
              <Link href={`/${locale}/contact?interest=${s.id}`} className="mt-4 inline-flex min-h-11 items-center self-start font-medium text-navy-900 underline decoration-gold-500 decoration-2 underline-offset-4 hover:bg-brand-50">{d.services.cta}</Link>
            </li>
          ))}
        </ul>
        <div id="albania-documents" className="mt-10 scroll-mt-20 rounded-lg border border-gold-500 p-6">
          <h2 className="text-lg font-semibold text-navy-900">{d.services.docsTitle}</h2>
          <p className="mt-1 text-slate-700">{d.services.docsLead}</p>
          <ul className="mt-4 grid gap-2 sm:grid-cols-2">
            {d.services.docs.map((x) => <li key={x} className="flex gap-2 text-slate-800"><CheckCircle2 className="mt-0.5 size-5 shrink-0 text-gold-700" aria-hidden />{x}</li>)}
          </ul>
        </div>
        <p className="mt-8 flex gap-3 rounded-lg bg-brand-50 p-4 text-sm text-slate-800"><Info className="mt-0.5 size-5 shrink-0 text-navy-900" aria-hidden />{d.services.note}</p>
      </section>
    </>
  );
}
