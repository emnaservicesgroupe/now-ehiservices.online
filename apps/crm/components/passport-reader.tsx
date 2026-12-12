"use client";
import { useId, useState } from "react";
import { Alert, Button, Card, StatusChip } from "@globe-bridge/ui";
import { api, apiUploadBinary } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage } from "@/lib/errors";
import { countryName } from "@/lib/details";
import type { Candidate } from "@/lib/candidates";

type Status = "fills_empty" | "same" | "conflict" | "needs_check";
type Field = "givenNames" | "familyName" | "sex" | "dateOfBirth" | "nationality" | "passportExpiry" | "passportNumber" | "passportCountry";
interface Suggestion { field: Field; read: string | null; current: string | null; status: Status; check: string; fillable: boolean }
interface Reading { readable: boolean; ok?: boolean; problems: string[]; suggestions: Suggestion[]; engine?: string; source?: string }

const TONE: Record<Status, "info" | "success" | "danger" | "warning"> = { fills_empty: "info", same: "success", conflict: "danger", needs_check: "warning" };
/** Fields a person may be offered to fill, in the order they are sent to the candidate record. */
const FILLABLE = ["dateOfBirth", "nationality", "passportExpiry", "sex"] as const;

/**
 * Read the passport's two printed lines (the machine-readable zone) and compare them with the file.
 * Nothing is saved by reading. "Fill the empty fields" is an ordinary edit of the candidate (same permission, same version check) and
 * only ever sets fields that are empty in the file and whose check digit passed. A value somebody already entered is shown, never replaced.
 */
export function PassportReader({ candidateId, version, canEdit, onApplied }: { candidateId: string; version: number; canEdit: boolean; onApplied: (c: Candidate) => void }) {
  const { t, locale } = useI18n();
  const uid = useId();
  const [text, setText] = useState("");
  const [reading, setReading] = useState<Reading | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const x = t.intake;
  const prob = (p: string) => (x.problems as Record<string, string>)[p] ?? p;

  async function read() {
    setBusy(true); setError(null); setDone(null);
    try {
      setReading(await api<Reading>(`/api/v1/candidates/${candidateId}/intake/passport-mrz`, { method: "POST", body: { mrz: text } }));
    } catch (e) { setReading(null); setError(errorMessage(t, e)); } finally { setBusy(false); }
  }

  /** The same comparison, from a photo or a scan read by the OCR engine on this computer (nothing is sent anywhere or stored). */
  async function readFile() {
    if (!file) return;
    setBusy(true); setError(null); setDone(null);
    try {
      setReading(await apiUploadBinary<Reading>(`/api/v1/candidates/${candidateId}/intake/passport-image`, file));
    } catch (e) { setReading(null); setError(errorMessage(t, e)); } finally { setBusy(false); }
  }

  async function fill() {
    if (!reading) return;
    const patch: Record<string, string> = {};
    for (const f of FILLABLE) {
      const s = reading.suggestions.find((y) => y.field === f);
      if (s?.fillable && s.read) patch[f] = s.read;
    }
    if (!Object.keys(patch).length) return;
    setBusy(true); setError(null); setDone(null);
    try {
      const c = await api<Candidate>(`/api/v1/candidates/${candidateId}`, { method: "PATCH", body: { version, ...patch } });
      onApplied(c);
      setDone(fmt(x.filled, { n: Object.keys(patch).length }));
      setReading(await api<Reading>(`/api/v1/candidates/${candidateId}/intake/passport-mrz`, { method: "POST", body: { mrz: text } }));
    } catch (e) { setError(errorMessage(t, e)); } finally { setBusy(false); }
  }

  const show = (s: Suggestion, v: string | null): string => {
    if (v === null || v === "") return "—";
    if (s.field === "passportNumber") return "••••" + v.slice(-4);
    if (s.field === "nationality" || s.field === "passportCountry") return countryName(v, locale);
    if (s.field === "sex") return v === "male" ? x.male : v === "female" ? x.female : x.unknown;
    return v;
  };
  const offered = reading?.suggestions.filter((s) => s.fillable && (FILLABLE as readonly string[]).includes(s.field)).length ?? 0;

  return (
    <Card className="space-y-3 p-4 sm:p-6" data-testid="passport-reader">
      <div>
        <h2 className="text-lg font-semibold text-navy-900">{x.title}</h2>
        <p className="mt-1 text-sm text-slate-600">{x.intro}</p>
      </div>
      <div>
        <label htmlFor={`${uid}-mrz`} className="mb-1 block text-sm font-medium text-slate-800">{x.label}</label>
        <textarea
          id={`${uid}-mrz`} dir="ltr" rows={3} spellCheck={false} autoCapitalize="characters" autoComplete="off"
          className="w-full rounded-md border border-slate-400 bg-white p-2 font-mono text-sm tracking-wider text-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-navy-700"
          placeholder={"P<ALBTESTI<<ELIRA<<<<<<<<<<<<<<<<<<<<<<<<<<<\nBA12345675ALB0102030F3109155<<<<<<<<<<<<<<04"}
          value={text} onChange={(e) => setText(e.target.value)} data-testid="passport-reader-input"
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" onClick={read} loading={busy} disabled={text.trim().length < 80} data-testid="passport-reader-read">{x.read}</Button>
        <span className="text-xs text-slate-600">{x.noScan}</span>
      </div>
      <div className="space-y-2 rounded-md bg-slate-50 p-3">
        <label htmlFor={`${uid}-file`} className="block text-sm font-medium text-slate-800">{x.fileLabel}</label>
        <input id={`${uid}-file`} type="file" accept="image/jpeg,image/png,application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          className="block w-full text-sm" data-testid="passport-reader-file" />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="secondary" onClick={readFile} loading={busy} disabled={!file} data-testid="passport-reader-read-file">{x.readFile}</Button>
          <span className="text-xs text-slate-600">{x.fileNote}</span>
        </div>
        {reading?.engine && <p className="text-xs text-slate-600" data-testid="passport-reader-engine">{fmt(x.engine, { name: reading.engine })}</p>}
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {done && <Alert tone="success"><span data-testid="passport-reader-done">{done}</span></Alert>}
      {reading && !reading.readable && (
        <Alert tone="warning"><span data-testid="passport-reader-unreadable">{reading.problems.map(prob).join(" ")}</span></Alert>
      )}
      {reading?.readable && (
        <div className="space-y-3">
          {!reading.ok && <Alert tone="warning"><span data-testid="passport-reader-warn">{reading.problems.map(prob).join(" ")}</span></Alert>}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[34rem] text-sm" data-testid="passport-reader-table">
              <caption className="sr-only">{x.title}</caption>
              <thead>
                <tr className="border-b border-slate-300 text-start text-slate-700">
                  <th scope="col" className="py-2 pe-3 text-start font-medium">{x.field}</th>
                  <th scope="col" className="py-2 pe-3 text-start font-medium">{x.inPassport}</th>
                  <th scope="col" className="py-2 pe-3 text-start font-medium">{x.inFile}</th>
                  <th scope="col" className="py-2 text-start font-medium">{x.result}</th>
                </tr>
              </thead>
              <tbody>
                {reading.suggestions.map((s) => (
                  <tr key={s.field} className="border-b border-slate-200 align-top" data-testid={`passport-reader-${s.field}`}>
                    <th scope="row" className="py-2 pe-3 text-start font-medium text-slate-800">{x.fields[s.field]}</th>
                    <td className="py-2 pe-3"><bdi className="ltr-iso">{show(s, s.read)}</bdi></td>
                    <td className="py-2 pe-3"><bdi className="ltr-iso">{s.field === "passportNumber" ? (s.current ? x.stored : "—") : show(s, s.current)}</bdi></td>
                    <td className="py-2"><StatusChip tone={TONE[s.status]}>{x.status[s.status]}</StatusChip></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-slate-600">{x.namesNote} {x.numberNote}</p>
          {canEdit && offered > 0 && (
            <Button type="button" onClick={fill} loading={busy} data-testid="passport-reader-fill">{fmt(x.fill, { n: offered })}</Button>
          )}
        </div>
      )}
    </Card>
  );
}
