"use client";
import { useEffect, useId, useState } from "react";
import { Alert, Button, Skeleton } from "@globe-bridge/ui";
import { Download } from "lucide-react";
import { api, apiBlob } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";

type Doc = { id: string; kind: string; name: string; size: number; contentType: string; uploadedAt: string };
type Application = {
  reference: string; route: string; locale: "en" | "ar"; submittedAt: string | null; consentVersion: string | null;
  data: Record<string, string | number | undefined>; documents: Doc[];
};

/** Field order shown to staff; anything the applicant left out is simply not listed. */
const FIELD_ORDER = [
  "givenNames", "familyName", "dateOfBirth", "sex", "nationality", "residenceCountry", "destinationCountry", "phone", "email",
  "profession", "yearsExperience", "fatherGivenNames", "motherGivenNames", "cvLanguage", "message",
] as const;

const kb = (n: number) => (n >= 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/**
 * What the person typed and uploaded on the public application form, shown to staff who may see the enquiry.
 * Loaded only when opened, so the inbox list stays light and the files are not touched until someone asks.
 */
export function ApplicationPanel({ inquiryId }: { inquiryId: string }) {
  const { t, date, f } = useI18n();
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [app, setApp] = useState<Application | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyDoc, setBusyDoc] = useState<string | null>(null);

  useEffect(() => {
    if (!open || app) return;
    let live = true;
    (async () => {
      try {
        const a = await api<Application>(`/api/v1/inquiries/${inquiryId}/application`);
        if (live) setApp(a);
      } catch (e) { if (live) setError(errorMessage(t, e)); }
    })();
    return () => { live = false; };
  }, [open, app, inquiryId, t]);

  async function download(d: Doc) {
    setError(null); setBusyDoc(d.id);
    try {
      const { blob } = await apiBlob(`/api/v1/inquiries/${inquiryId}/application/documents/${d.id}`);
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = href; a.download = d.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 10_000);
    } catch (e) { setError(errorMessage(t, e)); }
    finally { setBusyDoc(null); }
  }

  const shown = app ? FIELD_ORDER.filter((k) => app.data[k] !== undefined && app.data[k] !== "") : [];
  return (
    <details className="mt-3 rounded-md border border-slate-200 bg-slate-50 p-3 text-sm" data-testid="application-panel" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="inline-flex min-h-11 cursor-pointer items-center font-medium text-navy-900">{t.app.show}</summary>
      <div className="mt-2 space-y-3" aria-labelledby={`${uid}-h`}>
        {error && <Alert tone="danger">{error}</Alert>}
        {!app && !error && <div role="status" aria-label={t.app.loading}><Skeleton className="h-16" /></div>}
        {app && (
          <>
            <p id={`${uid}-h`} className="text-slate-700">
              {t.app.reference}: <span className="ltr-iso font-medium">{app.reference}</span> · {t.app.route}: {t.app.routes[app.route] ?? app.route}
              {app.submittedAt && <> · {t.app.submitted}: {date(app.submittedAt)}</>}
            </p>
            <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
              {shown.map((k) => (
                <div key={k} className="flex flex-wrap gap-x-2">
                  <dt className="text-slate-600">{t.app.fields[k] ?? k}:</dt>
                  <dd className="min-w-0 break-words font-medium text-slate-900">{String(app.data[k])}</dd>
                </div>
              ))}
            </dl>
            <div>
              <h3 className="font-semibold text-navy-900">{t.app.docs}</h3>
              {app.documents.length === 0 ? <p className="text-slate-600">{t.app.noDocs}</p> : (
                <ul className="mt-1 space-y-1">
                  {app.documents.map((d) => (
                    <li key={d.id} className="flex flex-wrap items-center gap-2">
                      <span>{t.app.kinds[d.kind] ?? d.kind}</span>
                      <span className="text-xs text-slate-600">{f("{n} · {s}", { n: d.name, s: kb(d.size) })}</span>
                      <Button variant="secondary" loading={busyDoc === d.id} onClick={() => download(d)} aria-label={`${t.app.download}: ${t.app.kinds[d.kind] ?? d.kind}`}>
                        <Download className="size-4" aria-hidden /> {t.app.download}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              <p className="mt-2 text-xs text-slate-600">{t.app.notScanned}</p>
            </div>
          </>
        )}
      </div>
    </details>
  );
}
