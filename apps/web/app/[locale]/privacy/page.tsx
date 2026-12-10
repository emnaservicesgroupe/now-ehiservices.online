import { PageHeader } from "@/components/info-page";
import { fmt } from "@/lib/content";
import { dictFor, titled, type PageProps } from "@/lib/page";

export const generateMetadata = titled((d) => d.meta.privacyTitle, "/privacy");

// Must match CONSENT_VERSION in the API (privacy-2026-12-draft): the date below is the date of THIS text, not of the build.
const TEXT_DATE = "2026-12-09";

export default async function Privacy({ params }: PageProps) {
  const { locale, d } = await dictFor(params);
  return (
    <>
      <PageHeader title={d.privacy.title} lead={fmt(d.privacy.updated, { d: new Intl.DateTimeFormat(locale === "ar" ? "ar-u-nu-latn" : "en-GB", { dateStyle: "long", timeZone: "UTC" }).format(new Date(TEXT_DATE)) })} />
      <section className="mx-auto max-w-3xl space-y-7 px-4 py-12 sm:px-6">
        {d.privacy.sections.map((s) => (
          <div key={s.t}><h2 className="text-lg font-semibold text-navy-900">{s.t}</h2><p className="mt-1.5 text-slate-700">{s.b}</p></div>
        ))}
      </section>
    </>
  );
}
