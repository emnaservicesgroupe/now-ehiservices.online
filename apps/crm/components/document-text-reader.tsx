"use client";
import { useId, useState } from "react";
import { Alert, Button, Card } from "@globe-bridge/ui";
import { apiUploadBinary } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";

interface TextReading { engine: string; verified: false; pages: string[][]; parents: Array<{ who: "father" | "mother"; value: string; line: number }> }

/**
 * Read the text of a document (birth certificate, ID card, contract) with the OCR engine on this computer, for a person to READ.
 * Nothing is verified and nothing is written into the file: the screen says so, and parents' names found by their printed label are
 * offered as hints to type in, because handwriting, stamps and photocopies make the reading unreliable (Arabic especially).
 */
export function DocumentTextReader({ candidateId }: { candidateId: string }) {
  const { t } = useI18n();
  const uid = useId();
  const x = t.docText;
  const [file, setFile] = useState<File | null>(null);
  const [out, setOut] = useState<TextReading | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function read() {
    if (!file) return;
    setBusy(true); setError(null);
    try { setOut(await apiUploadBinary<TextReading>(`/api/v1/candidates/${candidateId}/intake/document-text`, file)); }
    catch (e) { setOut(null); setError(errorMessage(t, e)); } finally { setBusy(false); }
  }

  return (
    <Card className="space-y-3 p-4 sm:p-6" data-testid="document-text-reader">
      <div>
        <h2 className="text-lg font-semibold text-navy-900">{x.title}</h2>
        <p className="mt-1 text-sm text-slate-600">{x.intro}</p>
      </div>
      <div className="space-y-2">
        <label htmlFor={`${uid}-f`} className="block text-sm font-medium text-slate-800">{x.label}</label>
        <input id={`${uid}-f`} type="file" accept="image/jpeg,image/png,application/pdf" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setOut(null); }}
          className="block w-full text-sm" data-testid="document-text-file" />
        <Button type="button" variant="secondary" onClick={read} loading={busy} disabled={!file} data-testid="document-text-read">{x.read}</Button>
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {out && (
        <div className="space-y-3">
          <Alert tone="warning"><span data-testid="document-text-warning">{x.unverified}</span></Alert>
          {out.parents.length > 0 && (
            <div data-testid="document-text-parents">
              <h3 className="text-sm font-semibold text-slate-900">{x.parentsTitle}</h3>
              <ul className="mt-1 list-disc ps-5 text-sm text-slate-800">
                {out.parents.map((p, i) => <li key={i}>{p.who === "father" ? x.father : x.mother}: <bdi>{p.value}</bdi> <span className="text-xs text-slate-500">({x.line} {p.line})</span></li>)}
              </ul>
            </div>
          )}
          <details>
            <summary className="cursor-pointer text-sm font-medium text-navy-800">{x.rawLines}</summary>
            <pre dir="auto" className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-slate-50 p-3 text-sm" data-testid="document-text-lines">{out.pages.map((p) => p.join("\n")).join("\n\n")}</pre>
          </details>
          {out.pages.flat().length === 0 && <p className="text-sm text-slate-700">{x.nothing}</p>}
        </div>
      )}
    </Card>
  );
}
