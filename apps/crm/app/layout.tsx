import type { Metadata, Viewport } from "next";
import { cookies } from "next/headers";
import "./globals.css";
import { I18nProvider } from "@/lib/i18n-context";
import { AuthProvider } from "@/lib/auth";
import { DICTS, dirOf, type Locale } from "@/lib/i18n";

export const metadata: Metadata = { title: "Globe Bridge CRM", robots: { index: false, follow: false } };
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#0a2342" };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const jar = await cookies();
  const locale: Locale = jar.get("gb_lang")?.value === "ar" ? "ar" : "en";
  return (
    <html lang={locale} dir={dirOf(locale)}>
      <body className="min-h-dvh bg-brand-50/40 antialiased">
        <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:start-2 focus:top-2 focus:z-50 focus:rounded focus:bg-white focus:px-3 focus:py-2">
          {locale === "ar" ? "تخطَّ إلى المحتوى" : "Skip to content"}
        </a>
        <I18nProvider locale={locale}>
          <AuthProvider>{children}</AuthProvider>
        </I18nProvider>
        <noscript>{DICTS[locale].common.loading} JavaScript is required.</noscript>
      </body>
    </html>
  );
}
