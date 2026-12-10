import { PageHeader } from "@/components/info-page";
import { dictFor, titled, type PageProps } from "@/lib/page";

export const generateMetadata = titled((d) => d.meta.aboutTitle, "/about");

export default async function About({ params }: PageProps) {
  const { d } = await dictFor(params);
  return (
    <>
      <PageHeader title={d.about.title} lead={d.about.lead} />
      <section className="mx-auto max-w-3xl space-y-8 px-4 py-12 sm:px-6">
        {d.about.sections.map((s) => (
          <div key={s.t}><h2 className="text-xl font-semibold text-navy-900">{s.t}</h2><p className="mt-2 text-slate-700">{s.b}</p></div>
        ))}
      </section>
    </>
  );
}
