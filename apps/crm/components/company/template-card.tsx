"use client";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Alert, Button, Card, EmptyState, Field, Input, Skeleton, StatusChip } from "@globe-bridge/ui";
import { api, apiUpload } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";

type Version = { id: string; version: number; fileName: string; sizeBytes: number; sha256: string; official: boolean; officialNote: string | null; active: boolean; uploadedAt: string; uploadedBy: string };
type State = { items: Version[]; usingBuiltIn: boolean };
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

// Versions of the blank I-Form. A new upload becomes the one in use; older ones stay and can be switched back to. A version is official only
// when the owner says so, with a note of where it came from: until then every filled form still says DRAFT – NOT OFFICIAL FORM.
export function TemplateCard({ entityId }: { entityId: string }) {
  const { t, locale } = useI18n();
  const uid = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<State | null>(null);
  const [official, setOfficial] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { setState(await api<State>(`/api/v1/form-templates/i-form?legalEntityId=${entityId}`)); }
    catch (e) { setError(errorMessage(t, e)); setState({ items: [], usingBuiltIn: true }); }
  }, [entityId, t]);
  useEffect(() => { void load(); }, [load]);

  async function upload(e: FormEvent) {
    e.preventDefault(); setError(null); setOk(null);
    const file = fileRef.current?.files?.[0];
    if (!file) { setError(t.cmp.tmplNeedFile); return; }
    setBusy(true);
    try {
      const q = `legalEntityId=${entityId}&official=${official}${official ? `&note=${encodeURIComponent(note.trim())}` : ""}`;
      setState(await apiUpload<State>(`/api/v1/form-templates/i-form?${q}`, file, DOCX, { "x-file-name": encodeURIComponent(file.name) }));
      setOk(t.cmp.tmplUploaded); setOfficial(false); setNote(""); if (fileRef.current) fileRef.current.value = "";
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }
  async function switchTo(path: string, body: object = {}) {
    setBusy(true); setError(null); setOk(null);
    try { setState(await api<State>(path, { method: "POST", body })); setOk(t.cmp.tmplSwitched); }
    catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }

  return (
    <Card className="p-4 sm:p-6">
      <h2 className="text-base font-semibold text-navy-900">{t.cmp.tmpl}</h2>
      <p className="mt-1 text-sm text-slate-600">{t.cmp.tmplHint}</p>
      {error && <div className="mt-3"><Alert tone="danger">{error}</Alert></div>}
      {ok && <div className="mt-3" aria-live="polite"><Alert tone="success">{ok}</Alert></div>}

      <form className="mt-4 grid gap-3 sm:grid-cols-2" onSubmit={upload} noValidate aria-label={t.cmp.tmpl}>
        <Field label={t.cmp.tmplFile} htmlFor={`${uid}-f`} hint={t.cmp.tmplRows}>
          <input id={`${uid}-f`} ref={fileRef} type="file" accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            className="block w-full text-sm text-slate-800 file:me-3 file:rounded-md file:border file:border-slate-300 file:bg-white file:px-3 file:py-2 file:text-sm file:font-medium" />
        </Field>
        <div className="space-y-2">
          <label className="flex items-start gap-2 text-sm text-slate-800" htmlFor={`${uid}-o`}>
            <input id={`${uid}-o`} type="checkbox" className="mt-1 h-4 w-4" checked={official} onChange={(e) => setOfficial(e.target.checked)} />
            <span>{t.cmp.tmplOfficialCheck}</span>
          </label>
          <p className="text-xs text-slate-600">{t.cmp.tmplOfficialHint}</p>
          {official && <Field label={t.cmp.tmplOfficialNote} htmlFor={`${uid}-n`}><Input id={`${uid}-n`} value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></Field>}
        </div>
        <div><Button type="submit" loading={busy} disabled={official && note.trim().length < 3}>{t.cmp.tmplUpload}</Button></div>
      </form>

      <div className="mt-5">
        {state === null ? <div className="space-y-3" role="status" aria-label={t.common.loading}><Skeleton className="h-10" /><Skeleton className="h-10" /></div> : (
          <>
            <p className="text-sm font-medium text-navy-900" data-testid="template-current">
              {state.usingBuiltIn ? t.cmp.tmplBuiltIn : `${t.cmp.tmplInUse}: ${t.cmp.tmplVersion} ${state.items.find((v) => v.active)?.version}`}
            </p>
            {state.items.length === 0 ? <EmptyState title={t.cmp.tmplNone} /> : (
              <ul className="mt-2 divide-y divide-slate-100 rounded-lg border border-slate-200" data-testid="template-versions">
                {state.items.map((v) => (
                  <li key={v.id} className="flex flex-wrap items-center justify-between gap-3 p-3" data-testid="template-version">
                    <div className="min-w-0 text-sm">
                      <p className="font-medium text-navy-900">
                        {t.cmp.tmplVersion} {v.version} · <bdi>{v.fileName}</bdi>{" "}
                        <StatusChip tone={v.official ? "success" : "warning"}>{v.official ? t.cmp.tmplOfficial : t.cmp.tmplDraft}</StatusChip>{" "}
                        {v.active && <StatusChip tone="info">{t.cmp.tmplInUse}</StatusChip>}
                      </p>
                      <p className="text-slate-600">{t.cmp.tmplUploadedBy} <bdi>{v.uploadedBy}</bdi> · {new Date(v.uploadedAt).toLocaleDateString(locale === "ar" ? "ar" : "en-GB")}{v.officialNote ? ` · ${v.officialNote}` : ""}</p>
                    </div>
                    {!v.active && <Button variant="secondary" loading={busy} onClick={() => void switchTo(`/api/v1/form-templates/i-form/${v.id}/activate`)}>{t.cmp.tmplUse}</Button>}
                  </li>
                ))}
              </ul>
            )}
            {!state.usingBuiltIn && <div className="mt-3"><Button variant="ghost" loading={busy} onClick={() => void switchTo("/api/v1/form-templates/i-form/use-builtin", { legalEntityId: entityId })}>{t.cmp.tmplUseBuiltIn}</Button></div>}
          </>
        )}
      </div>
    </Card>
  );
}
