import { Mail, MapPin, MessageCircle } from "lucide-react";
import { CONTACT, type Dict } from "@/lib/content";

/** Email, WhatsApp and office address. `tone="dark"` for the navy footer. */
export function ContactDetails({ d, tone = "light" }: { d: Dict; tone?: "light" | "dark" }) {
  const dark = tone === "dark";
  const label = dark ? "text-navy-100/80" : "text-slate-600";
  const value = dark ? "text-white hover:underline" : "font-medium text-navy-900 underline decoration-gold-500 decoration-2 underline-offset-4";
  const icon = dark ? "text-gold-500" : "text-gold-700";
  return (
    <ul className="space-y-3 text-sm" data-testid="contact-details">
      <li className="flex gap-3">
        <Mail className={`mt-0.5 size-5 shrink-0 ${icon}`} aria-hidden />
        <div><p className={label}>{d.reach.email}</p><a href={`mailto:${CONTACT.email}`} className={`ltr-iso break-all ${value}`}>{CONTACT.email}</a></div>
      </li>
      <li className="flex gap-3">
        <MessageCircle className={`mt-0.5 size-5 shrink-0 ${icon}`} aria-hidden />
        <div><p className={label}>{d.reach.whatsapp}</p><a href={CONTACT.whatsappHref} rel="noopener noreferrer" target="_blank" className={`ltr-iso ${value}`}>{CONTACT.whatsapp}</a></div>
      </li>
      <li className="flex gap-3">
        <MapPin className={`mt-0.5 size-5 shrink-0 ${icon}`} aria-hidden />
        <div><p className={label}>{d.reach.office}</p><p className={dark ? "text-white" : "text-slate-800"} lang="sq" dir="ltr">{CONTACT.address}</p></div>
      </li>
    </ul>
  );
}
