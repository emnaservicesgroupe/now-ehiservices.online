"use client";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Alert, Button, Card, Field, Input, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { FileDown, Upload } from "lucide-react";
import { api, apiBlob, apiUploadBinary } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { passportState } from "@/lib/candidates";
import { DateInput } from "@/components/date-input";

const MAX_BYTES = 10 * 1024 * 1024;
const KINDS = ["passport_scan", "visa", "residence_permit", "national_id", "driving_licence", "cv", "birth_certificate", "diploma",
  "experience_certificate", "professional_certificate", "employment_contract", "insurance", "ican", "other"] as const;

type Item = {
  id: string; kind: string; version: number; contentType: string; byteSize: number; originalName: string; expiresOn: string | null; uploadedAt: string; isLatest: boolean;
  review: { status: "verified" | "rejected" | "needs_review"; note: string | null; reviewedAt: string } | null;
  scanResult: "clean" | null;
  /** What the system could say about a PDF when it arrived. Information for the reviewer, never proof. */
  quality: { pages: number | null; hasImage: boolean; producer: string | null; flags: string[] } | null;
};
const REVIEW_TONE = { verified: "success", rejected: "danger", needs_review: "warning" } as const;
const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** A candidate's documents: one block per document type, the newest version on top, earlier versions one click away.
 *  What the person may do (see / add / review) comes from their permissions; the server enforces the same rules. */
export function DocumentsPanel({ candidateId, canUpload, canReview }: { candidateId: string; canUpload: boolean; canReview: boolean }) {
  const { t, f, date } = useI18n();
  const uid = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<Item[] | null>(null);
  const [kind, setKind] = useState<string>("passport_scan");
  const [file, setFile] = useState<File | null>(null);
  const [expires, setExpires] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setItems((await api<{ items: Item[] }>(`/api/v1/candidates/${candidateId}/documents`)).items); }
    catch (e) { setItems([]); setError(errorMessage(t, e)); }
  }, [candidateId, t]);
  useEffect(() => { void load(); }, [load]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null); setInfo(null);
    if (!file) { setError(t.docs.pick); return; }
    if (file.size > MAX_BYTES) { setError(t.docs.tooBig); return; }
    setBusy(true);
    try {
      const qs = new URLSearchParams({ kind, name: file.name, ...(expires ? { expiresOn: expires } : {}) });
      const r = await apiUploadBinary<{ version: number }>(`/api/v1/candidates/${candidateId}/documents?${qs}`, file);
      setInfo(r.replayed ? t.docs.same : f(t.docs.saved, { n: r.version }));
      setFile(null); setExpires("");
      if (fileInput.current) fileInput.current.value = "";
      await load();
    } catch (err) { setError(errorMessage(t, err)); }
    finally { setBusy(false); }
  }

  async function download(it: Item) {
    setError(null);
    try {
      const { blob } = await apiBlob(`/api/v1/documents/${it.id}`);
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = href; a.download = it.originalName;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 10_000);
    } catch (err) { setError(errorMessage(t, err)); }
  }

  const kinds = items ? KINDS.filter((k) => items.some((i) => i.kind === k)) : [];
  return (
    <Card className="space-y-4 p-4 sm:p-6" aria-labelledby={`${uid}-h`} data-testid="documents-panel">
      <div>
        <h2 id={`${uid}-h`} className="text-lg font-semibold text-navy-900">{t.docs.title}</h2>
        <p className="mt-1 text-sm text-slate-700">{t.docs.intro}</p>
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      <div aria-live="polite">{info && <Alert tone="success">{info}</Alert>}</div>

      {canUpload && (
        <form onSubmit={submit} className="grid gap-3 rounded-md border border-slate-200 p-3 sm:grid-cols-2" aria-label={t.docs.upload}>
          <Field label={t.docs.kind} htmlFor={`${uid}-kind`}>
            <Select id={`${uid}-kind`} value={kind} onChange={(e) => setKind(e.target.value)}>
              {KINDS.map((k) => <option key={k} value={k}>{t.docs.kinds[k] ?? k}</option>)}
            </Select>
          </Field>
          <Field label={t.docs.file} htmlFor={`${uid}-file`} hint={kind === "passport_scan" ? t.docs.passportPdfHint : undefined}>
            <input ref={fileInput} id={`${uid}-file`} type="file"
              accept={kind === "passport_scan" ? ".pdf,application/pdf" : ".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"}
              className="block min-h-11 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 file:me-3 file:rounded file:border-0 file:bg-brand-50 file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-navy-900"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </Field>
          <Field label={t.docs.expires} htmlFor={`${uid}-exp`} hint={t.docs.expiresHint}>
            <DateInput id={`${uid}-exp`} min="1950-01-01" max="2100-12-31" value={expires} onChange={(e) => setExpires(e.target.value)} />
          </Field>
          <div className="flex items-end"><Button type="submit" loading={busy}><Upload className="size-4" aria-hidden />{busy ? t.docs.uploading : t.docs.upload}</Button></div>
        </form>
      )}

      {items === null ? <Skeleton className="h-20" /> : kinds.length === 0 ? <p className="text-sm text-slate-700">{t.docs.none}</p> : (
        <ul className="space-y-3">
          {kinds.map((k) => {
            const versions = items.filter((i) => i.kind === k).sort((a, b) => b.version - a.version);
            const [latest, ...older] = versions as [Item, ...Item[]];
            return (
              <li key={k} className="rounded-md border border-slate-200 p-3" data-testid="document-kind">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-medium text-navy-900">{t.docs.kinds[k] ?? k}</h3>
                  <StatusChip tone="info">{f(t.docs.version, { n: latest.version })}</StatusChip>
                  <ReviewChip item={latest} />
                  <ScanChip item={latest} />
                  <QualityNote item={latest} />
                  <ExpiryChip item={latest} />
                </div>
                <Row it={latest} onDownload={download} date={date} />
                {canReview && <ReviewForm item={latest} onSaved={load} onError={setError} />}
                {older.length > 0 && (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-sm font-medium text-navy-900">{f(t.docs.history, { n: older.length })}</summary>
                    <ul className="mt-2 space-y-2 border-s-2 border-slate-200 ps-3">
                      {older.map((o) => (
                        <li key={o.id}>
                          <div className="flex flex-wrap items-center gap-2 text-sm"><StatusChip tone="neutral">{f(t.docs.version, { n: o.version })}</StatusChip><ReviewChip item={o} /><ScanChip item={o} /></div>
                          <Row it={o} onDownload={download} date={date} />
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-xs text-slate-600">{t.docs.scanNote}</p>
    </Card>
  );
}

function Row({ it, onDownload, date }: { it: Item; onDownload: (it: Item) => void; date: (iso: string) => string }) {
  const { t } = useI18n();
  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-sm">
      <span className="min-w-0 break-all text-slate-700"><bdi>{it.originalName}</bdi> · {size(it.byteSize)} · {date(it.uploadedAt)}{it.expiresOn ? ` · ${t.docs.expires.split(" (")[0]}: ${it.expiresOn}` : ""}</span>
      <Button variant="secondary" onClick={() => onDownload(it)}><FileDown className="size-4" aria-hidden />{t.docs.download}<span className="sr-only"> — <bdi>{it.originalName}</bdi></span></Button>
    </div>
  );
}

function ReviewChip({ item }: { item: Item }) {
  const { t } = useI18n();
  return item.review ? <StatusChip tone={REVIEW_TONE[item.review.status]}>{t.docs.review[item.review.status] ?? ""}</StatusChip> : <StatusChip tone="neutral">{t.docs.review["none"] ?? ""}</StatusChip>;
}

function ScanChip({ item }: { item: Item }) {
  const { t } = useI18n();
  return item.scanResult === "clean" ? <StatusChip tone="success">{t.docs.scanOk}</StatusChip> : <StatusChip tone="neutral">{t.docs.scanNone}</StatusChip>;
}

/** For a PDF: the page count and the honest limits of the check. A PDF cannot prove it came from a scanner, so that is always said. */
function QualityNote({ item }: { item: Item }) {
  const { t, f } = useI18n();
  const q = item.quality;
  if (!q) return null;
  const labels = q.flags.map((x) => t.docs.qualityFlags[x]).filter(Boolean);
  return (
    <span className="flex flex-wrap items-center gap-1.5" data-testid="doc-quality">
      {q.pages != null && <StatusChip tone="neutral">{f(t.docs.pages, { n: q.pages })}</StatusChip>}
      {labels.map((l) => <StatusChip key={l} tone="warning">{l}</StatusChip>)}
      {q.producer && <span className="text-xs text-slate-600" dir="ltr" title={t.docs.producerHint}>{q.producer}</span>}
    </span>
  );
}

function ExpiryChip({ item }: { item: Item }) {
  const { t } = useI18n();
  if (!item.isLatest) return null;
  const st = passportState(item.expiresOn); // the same "expired / within 7 months" rule as passports
  return st === "expired" ? <StatusChip tone="danger">{t.docs.expired}</StatusChip> : st === "soon" ? <StatusChip tone="attention">{t.docs.soon}</StatusChip> : null;
}

function ReviewForm({ item, onSaved, onError }: { item: Item; onSaved: () => void; onError: (m: string | null) => void }) {
  const { t } = useI18n();
  const uid = useId();
  const [status, setStatus] = useState<"verified" | "rejected" | "needs_review">(item.review?.status ?? "verified");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [ok, setOk] = useState(false);
  async function save(e: FormEvent) {
    e.preventDefault();
    onError(null); setOk(false);
    if (status === "rejected" && !note.trim()) { onError(t.docs.review["needReason"] ?? ""); return; }
    setBusy(true);
    try {
      await api(`/api/v1/documents/${item.id}/review`, { method: "POST", body: { status, ...(note.trim() ? { note: note.trim() } : {}) } });
      setOk(true); setNote(""); onSaved();
    } catch (err) { onError(errorMessage(t, err)); }
    finally { setBusy(false); }
  }
  return (
    <details className="mt-2">
      <summary className="cursor-pointer text-sm font-medium text-navy-900">{t.docs.review["title"] ?? ""}</summary>
      <form onSubmit={save} className="mt-2 grid gap-3 sm:grid-cols-[12rem_1fr_auto] sm:items-end">
        <Field label={t.docs.review["status"] ?? ""} htmlFor={`${uid}-s`}>
          <Select id={`${uid}-s`} value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
            <option value="verified">{t.docs.review["verified"] ?? ""}</option><option value="needs_review">{t.docs.review["needs_review"] ?? ""}</option><option value="rejected">{t.docs.review["rejected"] ?? ""}</option>
          </Select>
        </Field>
        <Field label={t.docs.review["note"] ?? ""} htmlFor={`${uid}-n`}>
          <Input id={`${uid}-n`} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <Button type="submit" variant="secondary" loading={busy}>{t.docs.review["save"] ?? ""}</Button>
        {ok && <p className="text-sm text-green-800 sm:col-span-3" role="status">{t.docs.review["saved"] ?? ""}</p>}
      </form>
    </details>
  );
}
