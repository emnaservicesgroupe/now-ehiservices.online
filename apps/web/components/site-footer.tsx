import Link from "next/link";
import { BrandMark } from "@globe-bridge/ui";
import { fmt, type Dict, type Locale } from "@/lib/content";
import { CONTACT, mailtoUrl, whatsappUrl } from "@/lib/contact";

export function SiteFooter({ locale, d }: { locale: Locale; d: Dict }) {
  const base = `/${locale}`;
  return (
    <footer className="bg-navy-900 text-navy-100">
      <div className="mx-auto grid max-w-6xl gap-8 px-4 py-10 sm:px-6 md:grid-cols-[1.5fr_1fr_1fr]">
        <div className="space-y-3">
          <BrandMark className="text-white" label={d.brand} />
          <p className="max-w-sm text-sm">{d.tagline}</p>
          <p className="max-w-sm text-xs text-navy-100/80">{d.footer.disclaimer}</p>
        </div>
        <nav aria-label="Footer" className="text-sm">
          <ul className="space-y-1">
            {[["services", d.nav.services], ["employers", d.nav.employers], ["agencies", d.nav.agencies], ["about", d.nav.about]].map(([p, l]) => (
              <li key={p}><Link href={`${base}/${p}`} className="inline-flex min-h-11 items-center hover:text-white hover:underline">{l}</Link></li>
            ))}
          </ul>
        </nav>
        <ul className="space-y-1 text-sm">
          <li><Link href={`${base}/contact`} className="inline-flex min-h-11 items-center hover:text-white hover:underline">{d.nav.contact}</Link></li>
          <li><Link href={`${base}/privacy`} className="inline-flex min-h-11 items-center hover:text-white hover:underline">{d.footer.privacy}</Link></li>
          <li><a href={whatsappUrl()} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center hover:text-white hover:underline"><span className="me-1">{d.contact.whatsappLabel}:</span><span dir="ltr">{CONTACT.whatsappDisplay}</span></a></li>
          <li><a href={mailtoUrl()} className="inline-flex min-h-11 items-center break-all hover:text-white hover:underline"><span dir="ltr">{CONTACT.email}</span></a></li>
        </ul>
      </div>
      <div className="border-t border-white/10 px-4 py-4 text-center text-xs text-navy-100/80">{fmt(d.footer.rights, { y: new Date().getFullYear() })}</div>
    </footer>
  );
}
