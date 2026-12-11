"use client";
import { use, useEffect, useState } from "react";
import { Alert, Card, Skeleton, StatusChip } from "@globe-bridge/ui";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { countryName } from "@/lib/details";
import { day, money } from "@/lib/prices";
import { flagEmoji } from "@/lib/flags";
import { OFFICE } from "@/lib/brand";
import type { TrackingDocument, TrackingPage } from "@/lib/tracking";

const DOC_TONE: Record<TrackingDocument["status"], "success" | "warning" | "danger"> = {
  received: "success", missing: "warning", rejected: "danger", expired: "danger",
};

const appTone = (s: string) =>
  ["rejected", "visa_refused", "cancelled", "withdrawn"].includes(s) ? "danger" as const
  : ["accepted", "contract_signed", "visa_received", "travelled"].includes(s) ? "success" as const : "info" as const;

/** What a candidate sees from their private link: no login, read only, their own procedure, payments and missing papers. */
export default function TrackingPageView({ params }: { params: Promise<{ code: string }> }) {
  const { code } = use(params);
  const { t, locale } = useI18n();
  const [page, setPage] = useState<TrackingPage | null>(null);
  const [gone, setGone] = useState(false);

  useEffect(() => {
    fetch(`/api/v1/public/track/${encodeURIComponent(code)}`, { credentials: "omit", cache: "no-store" })
      .then(async (r) => { if (!r.ok) { setGone(true); return; } setPage(await r.json() as TrackingPage); })
      .catch(() => setGone(true));
  }, [code]);

  return (
    <main id="main" className="mx-auto max-w-3xl space-y-5 p-4 sm:p-8">
      {gone ? (
        <Card className="p-6" data-testid="track-gone">
          <h1 className="text-xl font-semibold text-navy-900">{t.tk.goneTitle}</h1>
          <p className="mt-2 text-sm text-slate-700">{t.tk.goneBody}</p>
          <p className="mt-3 text-sm text-slate-800" dir="ltr">{OFFICE.email} · {OFFICE.whatsapp}</p>
        </Card>
      ) : !page ? <Skeleton className="h-40" /> : (
        <>
          <header className="space-y-1" data-testid="track-page">
            <p className="text-sm font-semibold uppercase tracking-wide text-gold-600"><bdi>{page.company}</bdi></p>
            <h1 className="text-2xl font-semibold text-navy-900">{fmt(t.tk.hello, { name: page.givenNames })}</h1>
            <p className="text-sm text-slate-700">
              {page.destinationCountry && <>{flagEmoji(page.destinationCountry)} {fmt(t.tk.destination, { country: countryName(page.destinationCountry, locale) })} · </>}
              {page.fileNo && <span dir="ltr">{page.fileNo}</span>}
            </p>
          </header>

          <Card className="space-y-3 p-4" data-testid="track-procedure">
            <h2 className="text-lg font-semibold text-navy-900">{t.tk.procedure}</h2>
            {page.applications.length === 0 ? <p className="text-sm text-slate-700">{t.tk.noApplications}</p> : (
              <ul className="space-y-2">
                {page.applications.map((a, i) => (
                  <li key={i} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 p-3 text-sm">
                    <span><bdi className="font-medium text-navy-900">{a.employer}</bdi>{a.position && <> · <bdi>{a.position}</bdi></>}</span>
                    <span className="flex items-center gap-2">
                      <StatusChip tone={appTone(a.status)}>{t.rec.statuses[a.status] ?? a.status}</StatusChip>
                      {a.since && <span className="text-xs text-slate-600">{fmt(t.tk.since, { date: day(a.since.slice(0, 10), locale) })}</span>}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          {page.services.map((s) => {
            const missing = s.documents.filter((d) => d.status !== "received" && !d.optional).length;
            return (
              <Card key={s.number} className="space-y-3 p-4" data-testid="track-service">
                <div>
                  <h2 className="text-lg font-semibold text-navy-900"><bdi>{s.name}</bdi></h2>
                  <p className="text-xs text-slate-600" dir="ltr">{s.number}</p>
                </div>
                {s.money ? (
                  <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4" data-testid="track-money">
                    <div><dt className="text-slate-600">{t.tk.price}</dt><dd className="font-medium" dir="ltr">{s.money.price === null ? t.tk.priceUnset : money(s.money.price, s.money.currency)}</dd></div>
                    <div><dt className="text-slate-600">{t.tk.paid}</dt><dd className="font-medium" dir="ltr">{money(s.money.paid, s.money.currency)}</dd></div>
                    <div><dt className="text-slate-600">{t.tk.waiting}</dt><dd className="font-medium" dir="ltr">{money(s.money.waiting, s.money.currency)}</dd></div>
                    <div><dt className="text-slate-600">{t.tk.remaining}</dt>
                      <dd className="font-medium">{s.money.paidInFull ? <span data-testid="track-paid-full"><StatusChip tone="success">{t.tk.paidInFull}</StatusChip></span>
                        : <span dir="ltr">{money(s.money.remaining, s.money.currency)}</span>}</dd></div>
                  </dl>
                ) : <p className="text-sm text-slate-700" data-testid="track-agency-paid">{t.tk.agencyPaid}</p>}
                {s.money && Number(s.money.waiting) > 0 && <p className="text-xs text-slate-600">{t.tk.waitingNote}</p>}
                {s.documents.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-sm font-semibold text-navy-900">
                      {missing === 0 ? t.rd.allReceived : fmt(t.rd.missingCount, { n: String(missing) })}
                    </h3>
                    <ul className="space-y-1 text-sm" data-testid="track-docs">
                      {s.documents.map((d, i) => (
                        <li key={i} className="flex items-center justify-between gap-2">
                          <span><bdi>{d.label}</bdi>{d.optional && !d.label.includes("(") && <span className="text-xs text-slate-600"> ({t.rd.optional})</span>}</span>
                          <StatusChip tone={DOC_TONE[d.status]}>{t.rd.status[d.status]}</StatusChip>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </Card>
            );
          })}

          <Alert tone="info">{t.tk.footer}</Alert>
          <p className="text-sm text-slate-800" dir="ltr">{OFFICE.email} · {OFFICE.whatsapp}</p>
          <p className="text-xs text-slate-600">{fmt(t.tk.validUntil, { date: day(page.expiresAt.slice(0, 10), locale) })}</p>
        </>
      )}
    </main>
  );
}
