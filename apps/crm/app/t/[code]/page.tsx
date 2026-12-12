"use client";
import { use, useEffect, useState } from "react";
import { Card, Skeleton } from "@globe-bridge/ui";
import { TrackingOverview } from "@/components/tracking-overview";
import { useI18n } from "@/lib/i18n-context";
import { useOffice } from "@/lib/office";
import type { TrackingPage } from "@/lib/tracking";

/** What a candidate sees from their private link: no login, read only, their own procedure, payments and missing papers. */
export default function TrackingPageView({ params }: { params: Promise<{ code: string }> }) {
  const { code } = use(params);
  const { t } = useI18n();
  const office = useOffice();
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
          <p className="mt-3 text-sm text-slate-800" dir="ltr">{office.email} · {office.whatsapp}</p>
        </Card>
      ) : !page ? <Skeleton className="h-40" /> : (
        <TrackingOverview page={page} />
      )}
    </main>
  );
}
