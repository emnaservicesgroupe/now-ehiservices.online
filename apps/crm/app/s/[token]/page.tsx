"use client";
import { use, useCallback, useEffect, useState } from "react";
import { Alert, Card, Skeleton } from "@globe-bridge/ui";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { countryName } from "@/lib/details";
import { day } from "@/lib/prices";
import { useOffice } from "@/lib/office";
import type { PortalRequest, SharedPage } from "@/lib/shares";
import { PortalActions } from "@/components/portal-actions";

/** What an employer sees from a shared link: no login, read only, nothing but the profile the sender chose to share. */
export default function SharedCandidatesPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const { t, locale } = useI18n();
  const office = useOffice();
  const [page, setPage] = useState<SharedPage | null>(null);
  const [gone, setGone] = useState(false);

  useEffect(() => {
    fetch(`/api/v1/public/shares/${encodeURIComponent(token)}`, { credentials: "omit", cache: "no-store" })
      .then(async (r) => { if (!r.ok) { setGone(true); return; } setPage(await r.json() as SharedPage); })
      .catch(() => setGone(true));
  }, [token]);
  // Employer portal: what this employer already selected, and where each one stands.
  const [requests, setRequests] = useState<PortalRequest[]>([]);
  const loadRequests = useCallback(() => {
    fetch(`/api/v1/public/shares/${encodeURIComponent(token)}/requests`, { credentials: "omit", cache: "no-store" })
      .then(async (r) => { if (r.ok) setRequests(((await r.json()) as { items: PortalRequest[] }).items); })
      .catch(() => undefined);
  }, [token]);
  useEffect(() => { loadRequests(); }, [loadRequests]);

  return (
    <main id="main" className="mx-auto max-w-5xl space-y-6 p-4 sm:p-8">
      {gone ? (
        <Card className="p-6" data-testid="share-gone">
          <h1 className="text-xl font-semibold text-navy-900">{t.sh.goneTitle}</h1>
          <p className="mt-2 text-sm text-slate-700">{t.sh.goneBody}</p>
          <p className="mt-3 text-sm text-slate-800" dir="ltr">{office.email} · {office.whatsapp}</p>
        </Card>
      ) : !page ? <Skeleton className="h-40" /> : (
        <>
          <header className="space-y-1" data-testid="share-page">
            <p className="text-sm font-semibold uppercase tracking-wide text-gold-600"><bdi>{page.company}</bdi></p>
            <h1 className="text-2xl font-semibold text-navy-900">{fmt(t.sh.pageTitle, { employer: page.employer, n: String(page.candidates.length) })}</h1>
            {page.note && <p className="text-sm text-slate-800"><bdi>{page.note}</bdi></p>}
            <p className="text-xs text-slate-600">{fmt(t.sh.validUntil, { date: day(page.expiresAt.slice(0, 10), locale) })}</p>
          </header>
          <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {page.candidates.map((c) => (
              <li key={c.id}>
                <Card className="h-full space-y-3 p-4" data-testid="shared-candidate">
                  <div className="flex gap-3">
                  {c.hasPhoto
                    // eslint-disable-next-line @next/next/no-img-element
                    ? <img src={`/api/v1/public/shares/${encodeURIComponent(token)}/photo/${c.id}`} alt="" className="size-20 shrink-0 rounded-lg object-cover" />
                    : <div className="size-20 shrink-0 rounded-lg bg-slate-100" aria-hidden />}
                  <div className="min-w-0 space-y-0.5 text-sm">
                    <p className="font-semibold text-navy-900"><bdi>{c.givenNames} {c.familyName}</bdi></p>
                    {c.profession && <p className="text-slate-800"><bdi>{c.profession}</bdi></p>}
                    <p className="text-slate-700">
                      {[c.sex ? (c.sex === "male" ? t.common.male : t.common.female) : null, c.age !== null ? fmt(t.sh.age, { n: String(c.age) }) : null,
                        c.nationality ? countryName(c.nationality, locale) : null].filter(Boolean).join(" · ")}
                    </p>
                    <p className="text-xs text-slate-600">
                      {c.passportValidUntil ? fmt(t.sh.passport, { date: day(c.passportValidUntil, locale) }) : t.sh.noPassport}
                    </p>
                    {c.fileNo && <p className="text-xs text-slate-500" dir="ltr">{c.fileNo}</p>}
                    {c.contacts && c.contacts.length > 0 && (
                      <ul className="pt-1 text-xs text-slate-800" data-testid="shared-contacts">
                        {c.contacts.map((k, i) => <li key={i} dir="ltr">{k.value}</li>)}
                      </ul>
                    )}
                  </div>
                  </div>
                  <PortalActions link={token} candidateId={c.id} request={requests.find((r) => r.candidateId === c.id)} onChange={loadRequests} />
                </Card>
              </li>
            ))}
          </ul>
          <footer className="border-t border-slate-200 pt-4 text-sm text-slate-700">
            <Alert tone="info">{t.ep.howItWorks}</Alert>
            <p className="mt-2" dir="ltr">{page.company} · {office.address}, {office.city} · {office.email} · {office.whatsapp}</p>
          </footer>
        </>
      )}
    </main>
  );
}
