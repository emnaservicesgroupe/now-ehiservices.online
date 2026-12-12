"use client";
import { useCallback, useEffect, useId, useState } from "react";
import { Copy, FileDown, Mail, MessageCircle } from "lucide-react";
import { Alert, Button, Card, Field, Input, Select, StatusChip } from "@globe-bridge/ui";
import { api, apiBlob } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage } from "@/lib/errors";
import { day } from "@/lib/prices";
import { ConfirmButton } from "@/components/confirm-button";
import { portalUrl, type PortalStaffUpload, type PortalStaffView } from "@/lib/portal";

const TONE = { pending: "info", accepted: "success", rejected: "danger" } as const;

/**
 * The candidate portal, staff side. Staff make an access code (shown once) and give the candidate the file number and the code.
 * Files the candidate sends wait here: staff open them, then add them to the file as a new version or reject them with a reason.
 */
export function CandidatePortal({ candidateId, givenNames, canEdit, canDocuments }: { candidateId: string; givenNames: string; canEdit: boolean; canDocuments: boolean }) {
  const { t, locale } = useI18n();
  const uid = useId();
  const [view, setView] = useState<PortalStaffView | null>(null);
  const [days, setDays] = useState("14");
  const [made, setMade] = useState<{ code: string; fileNo: string | null } | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [reason, setReason] = useState("");

  const load = useCallback(async () => {
    try { setView(await api<PortalStaffView>(`/api/v1/candidates/${candidateId}/portal`)); }
    catch (e) { setError(errorMessage(t, e)); }
  }, [candidateId, t]);
  useEffect(() => { void load(); }, [load]);

  async function create() {
    setBusy(true); setError(null); setCopied(false); setOk(null);
    try {
      const r = await api<{ code: string; fileNo: string | null }>(`/api/v1/candidates/${candidateId}/portal/access`, { method: "POST", body: { days: Number(days) } });
      setMade({ code: r.code, fileNo: r.fileNo }); await load();
    } catch (e) { setError(errorMessage(t, e)); } finally { setBusy(false); }
  }
  async function revoke() {
    setBusy(true); setError(null);
    try { await api(`/api/v1/candidates/${candidateId}/portal/access/revoke`, { method: "POST", body: {} }); setMade(null); await load(); }
    catch (e) { setError(errorMessage(t, e)); } finally { setBusy(false); }
  }
  async function open(u: PortalStaffUpload) {
    setError(null);
    try {
      const { blob } = await apiBlob(`/api/v1/portal-uploads/${u.id}/file`);
      const href = URL.createObjectURL(blob);
      window.open(href, "_blank", "noopener,noreferrer");
      setTimeout(() => URL.revokeObjectURL(href), 60_000);
    } catch (e) { setError(errorMessage(t, e)); }
  }
  async function accept(u: PortalStaffUpload) {
    setBusy(true); setError(null); setOk(null);
    try { await api(`/api/v1/portal-uploads/${u.id}/accept`, { method: "POST", body: {} }); setOk(t.cportal.acceptedOk); await load(); }
    catch (e) { setError(errorMessage(t, e)); } finally { setBusy(false); }
  }
  async function reject(u: PortalStaffUpload) {
    setBusy(true); setError(null); setOk(null);
    try { await api(`/api/v1/portal-uploads/${u.id}/reject`, { method: "POST", body: { reason: reason.trim() } }); setOk(t.cportal.rejectedOk); setRejecting(null); setReason(""); await load(); }
    catch (e) { setError(errorMessage(t, e)); } finally { setBusy(false); }
  }

  if (!view) return error ? <Card className="p-4"><Alert tone="danger">{error}</Alert></Card> : null;
  const info = view.access;
  const live = info && !info.expired && !info.locked;
  const url = portalUrl();
  const text = made ? fmt(t.cportal.message, { name: givenNames, url, fileNo: made.fileNo ?? "", code: made.code }) : "";

  return (
    <Card className="space-y-3 p-4 sm:p-6" data-testid="cportal-card">
      <div><h2 className="text-lg font-semibold text-navy-900">{t.cportal.title}</h2><p className="text-sm text-slate-700">{t.cportal.intro}</p></div>
      {error && <Alert tone="danger">{error}</Alert>}
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}

      {made && (
        <div className="space-y-2" data-testid="cportal-made">
          <Alert tone="success">{t.cportal.made}</Alert>
          <p className="text-xs text-slate-700">{t.cportal.onceNote}</p>
          <dl className="grid gap-2 text-sm sm:grid-cols-3">
            <div><dt className="text-slate-600">{t.cportal.page}</dt><dd className="font-medium" dir="ltr">{url}</dd></div>
            <div><dt className="text-slate-600">{t.cportal.fileNo}</dt><dd className="font-medium" dir="ltr" data-testid="cportal-fileno">{made.fileNo}</dd></div>
            <div><dt className="text-slate-600">{t.cportal.code}</dt><dd className="font-mono text-lg font-semibold tracking-wider text-navy-900" dir="ltr" data-testid="cportal-code">{made.code}</dd></div>
          </dl>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={() => { void navigator.clipboard?.writeText(text).then(() => setCopied(true)); }}>
              <Copy className="size-4" aria-hidden />{copied ? t.sh.copied : t.sh.copy}
            </Button>
            <a href={`https://wa.me/?text=${encodeURIComponent(text)}`} target="_blank" rel="noopener noreferrer"
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-300 px-3 text-sm font-medium text-navy-800 hover:bg-slate-50">
              <MessageCircle className="size-4" aria-hidden />{t.rd.whatsapp}
            </a>
            <a href={`mailto:?subject=${encodeURIComponent(t.cportal.subject)}&body=${encodeURIComponent(text)}`}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-300 px-3 text-sm font-medium text-navy-800 hover:bg-slate-50">
              <Mail className="size-4" aria-hidden />{t.rd.email}
            </a>
          </div>
        </div>
      )}

      <p className="text-sm text-slate-800" data-testid="cportal-state">
        {!info ? t.cportal.none
          : info.locked ? t.cportal.locked
          : info.expired ? fmt(t.cportal.expired, { date: day(info.expiresAt.slice(0, 10), locale) })
          : fmt(t.cportal.active, { date: day(info.expiresAt.slice(0, 10), locale), name: info.issuedByName ?? "—" })}
        {info && !info.locked && <> · {info.lastLoginAt ? fmt(t.cportal.lastLogin, { date: day(info.lastLoginAt.slice(0, 10), locale) }) : t.cportal.neverLogin}</>}
      </p>

      {canEdit && (
        <div className="flex flex-wrap items-end gap-2">
          <Field label={t.cportal.days} htmlFor={`${uid}-d`}>
            <Select id={`${uid}-d`} value={days} onChange={(e) => setDays(e.target.value)}>
              {["3", "7", "14", "30"].map((d) => <option key={d} value={d}>{fmt(t.sh.dayN, { n: d })}</option>)}
            </Select>
          </Field>
          <Button onClick={() => void create()} loading={busy} data-testid="cportal-create">{live || info?.locked ? t.cportal.replace : t.cportal.create}</Button>
          {info && !info.expired && <ConfirmButton label={t.cportal.revoke} confirm={t.cportal.revokeConfirm} onConfirm={() => void revoke()} busy={busy} />}
        </div>
      )}
      {canEdit && info && <p className="text-xs text-slate-600">{t.cportal.replaceNote}</p>}

      {canDocuments ? (
        <div className="space-y-2 border-t border-slate-100 pt-3" data-testid="cportal-uploads">
          <h3 className="text-sm font-semibold text-navy-900">{t.cportal.uploads}</h3>
          {view.uploads.length === 0 ? <p className="text-sm text-slate-700">{t.cportal.noUploads}</p> : (
            <ul className="space-y-2">
              {view.uploads.map((u) => (
                <li key={u.id} className="space-y-2 rounded-lg border border-slate-200 p-3 text-sm" data-testid="cportal-upload">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      <span className="font-medium text-navy-900">{t.cportal.kinds[u.kind] ?? u.kind}</span> · <bdi className="text-slate-700">{u.name}</bdi>
                      <span className="block text-xs text-slate-600">
                        {day(u.uploadedAt.slice(0, 10), locale)} · {u.scanned ? t.cportal.scanned : t.cportal.notScanned}{u.pages ? ` · ${fmt(t.cportal.pages, { n: String(u.pages) })}` : ""}
                        {u.status === "rejected" && u.rejectReason ? ` · ${fmt(t.cportal.reasonLabel, { reason: u.rejectReason })}` : ""}
                      </span>
                    </span>
                    <StatusChip tone={TONE[u.status]}>{t.cportal.status[u.status]}</StatusChip>
                  </div>
                  {u.status === "pending" && (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button size="sm" variant="secondary" onClick={() => void open(u)}><FileDown className="size-4" aria-hidden />{t.cportal.open}<span className="sr-only">: {u.name}</span></Button>
                      <Button size="sm" loading={busy} onClick={() => void accept(u)}>{t.cportal.accept}<span className="sr-only">: {u.name}</span></Button>
                      <Button size="sm" variant="ghost" aria-expanded={rejecting === u.id} onClick={() => { setRejecting(rejecting === u.id ? null : u.id); setReason(""); }}>{t.cportal.reject}<span className="sr-only">: {u.name}</span></Button>
                    </div>
                  )}
                  {rejecting === u.id && (
                    <form className="flex flex-col gap-2 sm:flex-row sm:items-end" onSubmit={(e) => { e.preventDefault(); void reject(u); }}>
                      <div className="flex-1">
                        <label className="text-xs font-medium text-slate-700" htmlFor={`${uid}-r-${u.id}`}>{t.cportal.rejectReason}</label>
                        <Input id={`${uid}-r-${u.id}`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} required />
                      </div>
                      <Button type="submit" size="sm" variant="danger" loading={busy} disabled={reason.trim().length < 3}>{t.cportal.rejectConfirm}</Button>
                    </form>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : <p className="text-xs text-slate-600">{t.cportal.needsDocs}</p>}
    </Card>
  );
}
