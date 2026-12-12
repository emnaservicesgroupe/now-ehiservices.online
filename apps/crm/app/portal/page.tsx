"use client";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { Alert, Button, Card, Field, Input, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { ApiError } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { day } from "@/lib/prices";
import { useOffice } from "@/lib/office";
import { TrackingOverview } from "@/components/tracking-overview";
import { portalFetch, portalToken, type PortalPage, type PortalUploadState } from "@/lib/portal";

const UP_TONE: Record<PortalUploadState, "info" | "success" | "danger"> = { pending: "info", accepted: "success", rejected: "danger" };

/**
 * The candidate portal. Public page: the candidate signs in with the file number and the access code the office gave them,
 * sees their own file (the same page as the private tracking link) and sends missing documents.
 * What they send waits for the office; it never changes their file by itself.
 */
export default function PortalPage() {
  const { t, locale, setLocale } = useI18n();
  const office = useOffice();
  const uid = useId();
  const [token, setToken] = useState<string | null>(null);
  const [page, setPage] = useState<PortalPage | null>(null);
  const [booting, setBooting] = useState(true);
  const [fileNo, setFileNo] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [kind, setKind] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [fileKey, setFileKey] = useState(0);

  const load = useCallback(async (tk: string) => {
    try { setPage(await portalFetch<PortalPage>("/api/v1/public/portal/me", { token: tk })); setToken(tk); }
    catch (e) {
      portalToken.clear(); setToken(null); setPage(null);
      if (e instanceof ApiError && e.status !== 401) setError(errorMessage(t, e));
    }
  }, [t]);
  useEffect(() => {
    const saved = portalToken.get();
    if (!saved) { setBooting(false); return; }
    void load(saved).finally(() => setBooting(false));
  }, [load]);

  async function signIn(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setNotice(null);
    try {
      const r = await portalFetch<{ token: string }>("/api/v1/public/portal/login", { method: "POST", json: { fileNo: fileNo.trim(), code: code.trim() } });
      portalToken.set(r.token); setCode(""); await load(r.token);
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }
  async function signOut() {
    if (token) await portalFetch("/api/v1/public/portal/logout", { method: "POST", token, json: {} }).catch(() => undefined);
    portalToken.clear(); setToken(null); setPage(null); setNotice(null); setError(null);
  }
  async function sendFile(e: FormEvent) {
    e.preventDefault();
    if (!token || !file || !kind) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      await portalFetch(`/api/v1/public/portal/documents?kind=${encodeURIComponent(kind)}&name=${encodeURIComponent(file.name)}`, { method: "POST", token, body: file });
      setNotice(t.cportal.sent); setFile(null); setKind(""); setFileKey((n) => n + 1); await load(token);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && err.code === "portal.closed") { portalToken.clear(); setToken(null); setPage(null); setError(t.cportal.sessionEnded); }
      else setError(errorMessage(t, err));
    } finally { setBusy(false); }
  }

  return (
    <main id="main" className="mx-auto max-w-3xl space-y-5 p-4 sm:p-8">
      <div className="flex justify-end">
        <Button variant="ghost" size="sm" onClick={() => setLocale(locale === "ar" ? "en" : "ar")} lang={locale === "ar" ? "en" : "ar"}>{locale === "ar" ? "English" : "العربية"}</Button>
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {notice && <div aria-live="polite"><Alert tone="success">{notice}</Alert></div>}

      {booting ? <Skeleton className="h-40" /> : !page ? (
        <Card className="space-y-4 p-6" data-testid="cportal-signin">
          <div><h1 className="text-2xl font-semibold text-navy-900">{t.cportal.signInTitle}</h1><p className="mt-1 text-sm text-slate-700">{t.cportal.signInIntro}</p></div>
          <form onSubmit={signIn} className="grid gap-3 sm:grid-cols-2" noValidate>
            <Field label={t.cportal.fileNoLabel} htmlFor={`${uid}-f`}>
              <Input id={`${uid}-f`} dir="ltr" value={fileNo} onChange={(e) => setFileNo(e.target.value)} autoComplete="off" autoCapitalize="characters" required />
            </Field>
            <Field label={t.cportal.codeLabel} htmlFor={`${uid}-c`} hint={t.cportal.codeHint}>
              <Input id={`${uid}-c`} dir="ltr" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" autoCapitalize="characters" spellCheck={false} required />
            </Field>
            <div className="flex justify-end sm:col-span-2">
              <Button type="submit" loading={busy} disabled={fileNo.trim().length < 3 || code.trim().length < 6}>{busy ? t.cportal.signingIn : t.cportal.signIn}</Button>
            </div>
          </form>
          <p className="text-sm text-slate-800" dir="ltr">{office.email} · {office.whatsapp}</p>
        </Card>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2" data-testid="cportal-page">
            <p className="text-xs text-slate-600">{t.cportal.expiresIn}</p>
            <Button variant="secondary" size="sm" onClick={() => void signOut()}>{t.cportal.signOut}</Button>
          </div>
          <TrackingOverview page={page} />

          <Card className="space-y-3 p-4" data-testid="cportal-send">
            <div><h2 className="text-lg font-semibold text-navy-900">{t.cportal.sendTitle}</h2><p className="text-sm text-slate-700">{t.cportal.sendIntro}</p></div>
            {page.uploadable.length === 0 ? <p className="text-sm text-slate-700">{t.cportal.nothingToSend}</p> : (
              <form onSubmit={sendFile} className="grid gap-3 sm:grid-cols-2" noValidate>
                <Field label={t.cportal.chooseKind} htmlFor={`${uid}-k`}>
                  <Select id={`${uid}-k`} value={kind} onChange={(e) => setKind(e.target.value)} required>
                    <option value="">{t.cportal.stillNeeded}…</option>
                    {page.uploadable.map((u) => <option key={u.kind} value={u.kind}>{t.cportal.kinds[u.kind] ?? u.label}</option>)}
                  </Select>
                </Field>
                <Field label={t.cportal.chooseFile} htmlFor={`${uid}-file`} {...(kind === "passport_scan" ? { hint: t.cportal.passportNote } : {})}>
                  <input key={fileKey} id={`${uid}-file`} type="file" required onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                    accept={kind === "passport_scan" ? "application/pdf" : "application/pdf,image/jpeg,image/png"}
                    className="block min-h-11 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900" />
                </Field>
                <div className="flex justify-end sm:col-span-2"><Button type="submit" loading={busy} disabled={!kind || !file}>{busy ? t.cportal.sending : t.cportal.send}</Button></div>
              </form>
            )}
          </Card>

          {page.uploads.length > 0 && (
            <Card className="space-y-2 p-4" data-testid="cportal-mine">
              <h2 className="text-lg font-semibold text-navy-900">{t.cportal.mine}</h2>
              <ul className="space-y-2 text-sm">
                {page.uploads.map((u, i) => (
                  <li key={i} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 p-3">
                    <span>
                      <span className="font-medium text-navy-900">{t.cportal.kinds[u.kind] ?? u.kind}</span> · <bdi className="text-slate-700">{u.name}</bdi>
                      <span className="block text-xs text-slate-600">{day(u.at.slice(0, 10), locale)}{u.status === "rejected" && u.reason ? ` · ${fmt(t.cportal.reasonLabel, { reason: u.reason })}` : ""}</span>
                    </span>
                    <StatusChip tone={UP_TONE[u.status]}>{t.cportal.myStatus[u.status]}</StatusChip>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
    </main>
  );
}
