import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { DICTS, isLocale, type Dict, type Locale } from "./content";

export type PageProps = { params: Promise<{ locale: string }> };

export async function dictFor(params: PageProps["params"]): Promise<{ locale: Locale; d: Dict }> {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  return { locale, d: DICTS[locale] };
}

export const titled = (pick: (d: Dict) => string, path: string) => async ({ params }: PageProps): Promise<Metadata> => {
  const { locale, d } = await dictFor(params);
  return { title: pick(d), alternates: { canonical: `/${locale}${path}`, languages: { en: `/en${path}`, ar: `/ar${path}` } } };
};
