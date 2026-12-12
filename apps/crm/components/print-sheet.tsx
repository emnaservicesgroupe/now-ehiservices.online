"use client";
import { Fragment, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useLogo } from "@/components/logo";
import { useOffice } from "@/lib/office";
import { useI18n } from "@/lib/i18n-context";

/** The company (first legal entity) every print is made for. */
export function useCompany() {
  const [c, setC] = useState<{ id: string; name: string } | null>(null);
  useEffect(() => { api<{ items: { id: string; name: string }[] }>("/api/v1/reference/entities").then((r) => setC(r.items[0] ?? null)).catch(() => setC(null)); }, []);
  return c;
}

/** One printed page: company logo, name, office address and contacts on top; the document title and number;
 *  the body; a footer. A4 in print, a white sheet on screen. */
export function PrintSheet({ title, number, date, children }: { title: string; number?: string | null; date?: string; children: React.ReactNode }) {
  const { t } = useI18n();
  const office = useOffice();
  const company = useCompany();
  const logo = useLogo("entity", company?.id);
  return (
    <article className="mx-auto w-full max-w-[210mm] bg-white p-8 text-[13px] leading-relaxed text-slate-900 shadow-card print:max-w-none print:p-0 print:shadow-none" data-testid="print-sheet">
      <header className="flex items-start justify-between gap-6 border-b-2 border-navy-900 pb-4">
        <div className="flex items-center gap-4">
          {/* eslint-disable-next-line @next/next/no-img-element -- a private object URL */}
          {logo ? <img src={logo} alt={company?.name ?? ""} className="h-16 max-w-[200px] object-contain" data-testid="print-logo" /> : null}
          <div>
            <p className="text-lg font-bold text-navy-900">{company?.name ?? ""}</p>
            <p className="text-xs text-slate-700">{office.address}</p>
            <p className="text-xs text-slate-700">{office.city}</p>
            <p className="text-xs text-slate-700" dir="ltr">{office.email} · <span className="whitespace-nowrap">WhatsApp {office.whatsapp}</span></p>
          </div>
        </div>
        <div className="text-end">
          <h1 className="text-xl font-bold uppercase tracking-wide text-navy-900">{title}</h1>
          {number && <p className="mt-1 font-mono text-sm" dir="ltr" data-testid="print-number">{number}</p>}
          {date && <p className="text-xs text-slate-700">{date}</p>}
        </div>
      </header>
      <div className="mt-6 space-y-5">{children}</div>
      <footer className="mt-10 border-t border-slate-300 pt-2 text-center text-[11px] text-slate-600">
        {company?.name} · {office.address}, {office.city} · <span dir="ltr">{office.email}</span> · {t.pt.footer}
      </footer>
    </article>
  );
}

export const Signatures = ({ left, right }: { left: string; right: string }) => (
  <div className="mt-12 grid grid-cols-2 gap-12">
    {[left, right].map((s) => <div key={s}><div className="h-14 border-b border-slate-500" /><p className="mt-1 text-xs text-slate-700">{s}</p></div>)}
  </div>
);

export const KV = ({ rows }: { rows: [string, React.ReactNode][] }) => (
  <dl className="grid grid-cols-[minmax(140px,auto)_1fr] gap-x-6 gap-y-1">
    {rows.map(([k, v]) => <Fragment key={k}><dt className="text-slate-600">{k}</dt><dd className="font-medium">{v}</dd></Fragment>)}
  </dl>
);

/** Company letterhead shown only on paper, for screens that print themselves (the reports page). */
export function PrintLetterhead() {
  const office = useOffice();
  const company = useCompany();
  const logo = useLogo("entity", company?.id);
  return (
    <div className="mb-4 hidden items-center gap-4 border-b-2 border-navy-900 pb-3 print:flex">
      {/* eslint-disable-next-line @next/next/no-img-element -- a private object URL */}
      {logo ? <img src={logo} alt="" className="h-12 max-w-[180px] object-contain" /> : null}
      <div className="text-xs text-slate-700"><p className="text-base font-bold text-navy-900">{company?.name}</p><p>{office.address}, {office.city}</p><p dir="ltr">{office.email} · <span className="whitespace-nowrap">WhatsApp {office.whatsapp}</span></p></div>
    </div>
  );
}
