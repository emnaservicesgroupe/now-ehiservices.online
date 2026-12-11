"use client";
import { useEffect, useId, useState } from "react";
import { Alert, Button, Card, Skeleton } from "@globe-bridge/ui";
import { FileDown } from "lucide-react";
import { api, apiBlob } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";

type Status = { applicable: boolean; canDownload: boolean; missing: string[] };

/** The Albania I-Form. Shown only for candidates whose destination is Albania (people abroad who are going to Albania included).
 *  `refreshKey` changes whenever the candidate or its photo changes, so the "still missing" list is never stale. */
export function IFormPanel({ candidateId, refreshKey }: { candidateId: string; refreshKey: string }) {
  const { t } = useI18n();
  const uid = useId();
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let alive = true;
    api<Status>(`/api/v1/candidates/${candidateId}/i-form/status`)
      .then((s) => alive && setStatus(s))
      .catch((e) => { if (alive) { setStatus({ applicable: false, canDownload: false, missing: [] }); setError(errorMessage(t, e)); } });
    return () => { alive = false; };
  }, [candidateId, refreshKey, t]);

  async function download() {
    setBusy(true); setError(null); setDone(false);
    try {
      const { blob, filename } = await apiBlob(`/api/v1/candidates/${candidateId}/i-form`);
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = href; a.download = filename ?? "I-Form.docx";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 10_000);
      setDone(true);
    } catch (e) { setError(errorMessage(t, e)); }
    finally { setBusy(false); }
  }

  if (!status) return <Skeleton className="h-24" />;
  if (!status.applicable) return error ? <Alert tone="danger">{error}</Alert> : null; // not an Albania candidate: nothing to offer
  return (
    <Card className="p-4 sm:p-6" aria-labelledby={`${uid}-h`} data-testid="iform-panel">
      <h2 id={`${uid}-h`} className="text-lg font-semibold text-navy-900">{t.iform.title}</h2>
      <p className="mt-1 text-sm text-slate-700">{t.iform.intro}</p>
      <p className="mt-1 text-sm text-slate-700">{t.iform.draftNote}</p>
      {status.missing.length > 0 && (
        <div className="mt-3 rounded-md bg-amber-50 p-3 text-sm text-amber-900" role="note">
          <p className="font-medium">{t.iform.missingTitle}</p>
          <ul className="mt-1 list-disc ps-5">{status.missing.map((m) => <li key={m}>{t.iform.missing[m] ?? m}</li>)}</ul>
        </div>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button onClick={download} loading={busy} disabled={!status.canDownload}><FileDown className="size-4" aria-hidden />{busy ? t.iform.preparing : t.iform.download}</Button>
        {!status.canDownload && <span className="text-sm text-slate-600">{t.iform.cannot}</span>}
      </div>
      {done && <div className="mt-3" aria-live="polite"><Alert tone="success">{t.iform.ready}</Alert></div>}
      {error && <div className="mt-3"><Alert tone="danger">{error}</Alert></div>}
      <p className="mt-3 text-xs text-slate-500">{t.iform.others}</p>
    </Card>
  );
}
