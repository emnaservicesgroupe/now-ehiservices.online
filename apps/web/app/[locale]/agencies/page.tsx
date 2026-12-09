import { InfoPage } from "@/components/info-page";
import { dictFor, titled, type PageProps } from "@/lib/page";

export const generateMetadata = titled((d) => d.meta.agenciesTitle, "/agencies");

export default async function Agencies({ params }: PageProps) {
  const { locale, d } = await dictFor(params);
  return <InfoPage locale={locale} title={d.agencies.title} lead={d.agencies.lead} points={d.agencies.points} cta={d.agencies.cta} interest="agency" />;
}
