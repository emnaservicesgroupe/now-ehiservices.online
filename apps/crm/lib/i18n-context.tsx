"use client";
import { createContext, useContext, useMemo } from "react";
import { DICTS, dirOf, fmt, type Dict, type Locale } from "./i18n";

type Ctx = { locale: Locale; dir: "ltr" | "rtl"; t: Dict; f: typeof fmt; date: (iso: string) => string; setLocale: (l: Locale) => void };
const I18n = createContext<Ctx | null>(null);

export function I18nProvider({ locale, children }: { locale: Locale; children: React.ReactNode }) {
  const value = useMemo<Ctx>(() => ({
    locale, dir: dirOf(locale), t: DICTS[locale], f: fmt,
    // Operational timezone is Europe/Tirane regardless of the viewer's device (docs/01 BR time rules).
    date: (iso) => new Intl.DateTimeFormat(locale === "ar" ? "ar-u-nu-latn" : "en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Tirane" }).format(new Date(iso)),
    setLocale: (l) => { document.cookie = `gb_lang=${l}; path=/; max-age=31536000; samesite=lax`; window.location.reload(); },
  }), [locale]);
  return <I18n.Provider value={value}>{children}</I18n.Provider>;
}

export function useI18n(): Ctx {
  const c = useContext(I18n);
  if (!c) throw new Error("useI18n outside I18nProvider");
  return c;
}
