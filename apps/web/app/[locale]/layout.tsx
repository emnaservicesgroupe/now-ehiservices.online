import type { Metadata, Viewport } from "next";
import { notFound } from "next/navigation";
import "../globals.css";
import { DICTS, LOCALES, dirOf, isLocale } from "@/lib/content";
import { SiteHeader } from "@/components/site-header";
import { SiteFooter } from "@/components/site-footer";

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#0a2342" };

export function generateStaticParams() {
  return LOCALES.map((locale) => ({ locale }));
}

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  if (!isLocale(locale)) return {};
  const d = DICTS[locale];
  return {
    title: { default: d.meta.homeTitle, template: `%s · ${d.brand}` },
    description: d.meta.homeDesc,
    alternates: { languages: { en: "/en", ar: "/ar" } },
    openGraph: { title: d.meta.homeTitle, description: d.meta.homeDesc, locale: locale === "ar" ? "ar" : "en", type: "website" },
  };
}

export default async function LocaleLayout({ children, params }: { children: React.ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const d = DICTS[locale];
  return (
    <html lang={locale} dir={dirOf(locale)}>
      <body className="flex min-h-dvh flex-col bg-white text-slate-900 antialiased">
        <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:start-2 focus:top-2 focus:z-50 focus:rounded focus:bg-white focus:px-3 focus:py-2">
          {locale === "ar" ? "تخطَّ إلى المحتوى" : "Skip to content"}
        </a>
        <SiteHeader locale={locale} d={d} />
        <main id="main" className="flex-1">{children}</main>
        <SiteFooter locale={locale} d={d} />
      </body>
    </html>
  );
}
