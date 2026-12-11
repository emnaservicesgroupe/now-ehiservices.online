"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { BrandMark, cn } from "@globe-bridge/ui";
import { Menu, X } from "lucide-react";
import type { Dict, Locale } from "@/lib/content";

export function SiteHeader({ locale, d }: { locale: Locale; d: Dict }) {
  const [open, setOpen] = useState(false);
  const path = usePathname();
  useEffect(() => setOpen(false), [path]);

  const base = `/${locale}`;
  const other: Locale = locale === "ar" ? "en" : "ar";
  const switchHref = path.replace(/^\/(en|ar)(?=\/|$)/, `/${other}`) || `/${other}`;
  const links = [
    { href: base, label: d.nav.home, exact: true },
    { href: `${base}/jobs`, label: d.nav.jobs },
    { href: `${base}/visas`, label: d.nav.visas },
    { href: `${base}/services`, label: d.nav.services },
    { href: `${base}/employers`, label: d.nav.employers },
    { href: `${base}/agencies`, label: d.nav.agencies },
    { href: `${base}/about`, label: d.nav.about },
  ];
  const active = (l: { href: string; exact?: boolean }) => (l.exact ? path === l.href : path.startsWith(l.href));

  return (
    <header className="sticky top-0 z-40 border-b border-slate-200 bg-white/95 backdrop-blur">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
        <Link href={base} className="text-navy-900" aria-label={d.brand}><BrandMark label={d.brand} /></Link>

        <nav aria-label={d.nav.primary} className="hidden items-center gap-1 lg:flex">
          {links.map((l) => (
            <Link key={l.href} href={l.href} aria-current={active(l) ? "page" : undefined}
              className={cn("min-h-11 rounded-md px-3 py-2.5 text-sm font-medium transition-colors hover:bg-brand-50", active(l) ? "text-navy-900 underline decoration-gold-500 decoration-2 underline-offset-8" : "text-slate-700")}>
              {l.label}
            </Link>
          ))}
        </nav>

        <div className="flex items-center gap-1 sm:gap-2">
          <Link href={switchHref} hrefLang={other} lang={other} className="min-h-11 rounded-md px-3 py-2.5 text-sm font-medium text-navy-900 hover:bg-brand-50">{d.nav.language}</Link>
          <Link href={`${base}/contact`} className="hidden min-h-11 items-center rounded-md bg-gold-500 px-4 text-sm font-semibold text-navy-900 transition hover:brightness-95 sm:inline-flex">{d.nav.cta}</Link>
          <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-controls="mobile-nav" aria-label={open ? d.nav.close : d.nav.menu}
            className="grid size-11 place-items-center rounded-md text-navy-900 hover:bg-brand-50 lg:hidden">
            {open ? <X className="size-5" aria-hidden /> : <Menu className="size-5" aria-hidden />}
          </button>
        </div>
      </div>

      <nav id="mobile-nav" aria-label={d.nav.primary} hidden={!open} className="border-t border-slate-200 bg-white lg:hidden">
        <ul className="mx-auto max-w-6xl space-y-1 px-4 py-3 sm:px-6">
          {links.map((l) => (
            <li key={l.href}><Link href={l.href} aria-current={active(l) ? "page" : undefined} className={cn("flex min-h-11 items-center rounded-md px-3 text-base font-medium hover:bg-brand-50", active(l) ? "bg-brand-50 text-navy-900" : "text-slate-800")}>{l.label}</Link></li>
          ))}
          <li><Link href={`${base}/contact`} className="mt-2 flex min-h-11 items-center justify-center rounded-md bg-gold-500 px-4 text-base font-semibold text-navy-900">{d.nav.cta}</Link></li>
        </ul>
      </nav>
    </header>
  );
}
