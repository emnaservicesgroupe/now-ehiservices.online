import { InfoPage } from "@/components/info-page";
import { dictFor, titled, type PageProps } from "@/lib/page";

export const generateMetadata = titled((d) => d.meta.employersTitle, "/employers");

export default async function Employers({ params }: PageProps) {
  const { locale, d } = await dictFor(params);
  return <InfoPage locale={locale} title={d.employers.title} lead={d.employers.lead} points={d.employers.points} cta={d.employers.cta} interest="employer" />;
}
