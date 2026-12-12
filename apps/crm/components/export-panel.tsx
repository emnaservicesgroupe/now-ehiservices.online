"use client";
import { useId, useState } from "react";
import { Alert, Button, Card } from "@globe-bridge/ui";
import { FileDown } from "lucide-react";
import { apiPostBlob } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";

const COLUMNS = ["fileNo", "givenNames", "familyName", "sex", "dateOfBirth", "nationality", "profession", "destinationCountry", "passportExpiry", "fatherName", "motherName", "documents", "createdAt"] as const;
const DEFAULT = ["fileNo", "givenNames", "familyName", "nationality", "profession", "destinationCountry"];
export const EXPORT_MAX = 200;

/** Choose columns and a file type for the picked candidates. The server decides what is allowed; this only asks for it. */
export function ExportPanel({ candidateIds, onClose }: { candidateIds: string[]; onClose: () => void }) {
  const { t, f, locale } = useI18n();
  const { can } = useAuth();
  const uid = useId();
  const [cols, setCols] = useState<string[]>(DEFAULT);
  const [contacts, setContacts] = useState(false);
  const [format, setFormat] = useState<"csv" | "xlsx">("xlsx");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const flip = (c: string) => setCols((all) => (all.includes(c) ? all.filter((x) => x !== c) : [...all, c]));
  const columns = [...COLUMNS.filter((c) => cols.includes(c)), ...(contacts ? ["phone", "email"] : [])];
  const tooMany = candidateIds.length > EXPORT_MAX;

  async function go() {
    setBusy(true); setError(null); setNotice(null);
    try {
      const { blob, filename, skipped } = await apiPostBlob("/api/v1/exports/candidates", { ids: candidateIds, columns, format, language: locale });
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = href; a.download = filename ?? `candidates.${format}`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 10_000);
      setNotice(skipped > 0 ? f(t.exp.skipped, { n: skipped }) : t.exp.done);
    } catch (e) { setError(errorMessage(t, e)); } finally { setBusy(false); }
  }

  return (
    <Card className="w-full space-y-3 p-4" data-testid="export-panel">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-navy-900">{t.exp.title}</h2>
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t.common.close}</Button>
      </div>
      <p className="text-sm text-slate-700" aria-live="polite">{f(t.exp.count, { n: candidateIds.length })}</p>
      {tooMany && <Alert tone="warning">{f(t.exp.max, { n: EXPORT_MAX })}</Alert>}
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-slate-800">{t.exp.columns}</legend>
        <div className="grid gap-x-4 gap-y-1 sm:grid-cols-2 lg:grid-cols-3">
          {COLUMNS.map((c) => (
            <label key={c} className="flex min-h-9 items-center gap-2 text-sm text-slate-800">
              <input type="checkbox" className="size-4" checked={cols.includes(c)} onChange={() => flip(c)} data-testid={`export-col-${c}`} />{t.exp.cols[c]}
            </label>
          ))}
          {can("candidate:export_contacts") && (
            <label className="flex min-h-9 items-center gap-2 text-sm font-medium text-slate-900">
              <input type="checkbox" className="size-4" checked={contacts} onChange={(e) => setContacts(e.target.checked)} data-testid="export-contacts" />{t.exp.contacts}
            </label>
          )}
        </div>
        {can("candidate:export_contacts") && <p className="text-xs text-slate-600">{t.exp.contactsHint}</p>}
      </fieldset>
      <div className="flex flex-wrap items-end gap-4">
        <label className="flex flex-col text-sm text-slate-800" htmlFor={`${uid}-fmt`}>{t.exp.format}
          <select id={`${uid}-fmt`} value={format} onChange={(e) => setFormat(e.target.value as "csv" | "xlsx")} className="mt-1 min-h-11 rounded-md border border-slate-300 bg-white px-3 text-sm">
            <option value="xlsx">{t.exp.xlsx}</option><option value="csv">{t.exp.csv}</option>
          </select>
        </label>
        <Button type="button" onClick={go} loading={busy} disabled={columns.length === 0 || tooMany || candidateIds.length === 0} data-testid="export-go">
          <FileDown className="size-4" aria-hidden />{busy ? t.exp.preparing : t.exp.download}
        </Button>
      </div>
      <p className="text-xs text-slate-600">{t.exp.note}</p>
      {error && <Alert tone="danger">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
    </Card>
  );
}
