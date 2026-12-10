import Link from "next/link";
import { CheckCircle2 } from "lucide-react";
import type { Interest } from "@/lib/content";

export function PageHeader({ title, lead }: { title: string; lead: string }) {
  return (
    <section className="bg-navy-900 text-white">
      <div className="mx-auto max-w-6xl px-4 py-12 sm:px-6 sm:py-16">
        <h1 className="max-w-3xl text-3xl font-semibold leading-tight sm:text-4xl">{title}</h1>
        <p className="mt-4 max-w-2xl text-lg text-navy-100">{lead}</p>
      </div>
    </section>
  );
}

export function InfoPage({ locale, title, lead, points, cta, interest }: { locale: string; title: string; lead: string; points: Array<{ t: string; b: string }>; cta: string; interest: Interest }) {
  return (
    <>
      <PageHeader title={title} lead={lead} />
      <section className="mx-auto max-w-6xl px-4 py-12 sm:px-6">
        <ul className="grid gap-5 md:grid-cols-2">
          {points.map((p) => (
            <li key={p.t} className="flex gap-4 rounded-lg border border-slate-200 p-5 shadow-card">
              <CheckCircle2 className="mt-0.5 size-6 shrink-0 text-gold-700" aria-hidden />
              <div><h2 className="text-base font-semibold text-navy-900">{p.t}</h2><p className="mt-1 text-slate-700">{p.b}</p></div>
            </li>
          ))}
        </ul>
        <div className="mt-10">
          <Link href={`/${locale}/contact?interest=${interest}`} className="inline-flex min-h-11 items-center rounded-md bg-navy-900 px-6 font-medium text-white hover:bg-navy-800">{cta}</Link>
        </div>
      </section>
    </>
  );
}
