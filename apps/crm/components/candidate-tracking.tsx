"use client";
import { useCallback, useEffect, useId, useState } from "react";
import { Copy, Mail, MessageCircle } from "lucide-react";
import { Alert, Button, Card, Field, Input, Select } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage } from "@/lib/errors";
import { day } from "@/lib/prices";
import { ConfirmButton } from "@/components/confirm-button";
import { trackingUrl, type TrackingLinkInfo } from "@/lib/tracking";

/**
 * The candidate's private tracking page. Staff make one link per candidate (a new one replaces the old), see when it
 * ends and how often it was opened, and can stop it. The link itself is shown once, right after it is made.
 */
export function CandidateTracking({ candidateId, givenNames, canEdit }: { candidateId: string; givenNames: string; canEdit: boolean }) {
  const { t, locale } = useI18n();
  const uid = useId();
  const [info, setInfo] = useState<TrackingLinkInfo | null | undefined>(undefined);
  const [days, setDays] = useState("180");
  const [made, setMade] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setInfo((await api<{ link: TrackingLinkInfo | null }>(`/api/v1/candidates/${candidateId}/tracking-link`)).link); }
    catch (e) { setError(errorMessage(t, e)); }
  }, [candidateId, t]);
  useEffect(() => { void load(); }, [load]);

  async function create() {
    setBusy(true); setError(null); setCopied(false);
    try {
      const r = await api<{ code: string; expiresAt: string }>(`/api/v1/candidates/${candidateId}/tracking-link`, { method: "POST", body: { days: Number(days) } });
      setMade(r.code); await load();
    } catch (e) { setError(errorMessage(t, e)); } finally { setBusy(false); }
  }
  async function revoke() {
    setBusy(true); setError(null);
    try { await api(`/api/v1/candidates/${candidateId}/tracking-link/revoke`, { method: "POST", body: {} }); setMade(null); await load(); }
    catch (e) { setError(errorMessage(t, e)); } finally { setBusy(false); }
  }

  if (info === undefined) return error ? <Card className="p-4"><Alert tone="danger">{error}</Alert></Card> : null;
  const url = made ? trackingUrl(made) : null;
  const text = url ? fmt(t.tk.message, { name: givenNames, url }) : "";
  const live = info && !info.expired;

  return (
    <Card className="space-y-3 p-4 sm:p-6" data-testid="tracking-card">
      <div>
        <h2 className="text-lg font-semibold text-navy-900">{t.tk.title}</h2>
        <p className="text-sm text-slate-700">{t.tk.intro}</p>
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {url && (
        <div className="space-y-2" data-testid="tracking-made">
          <Alert tone="success">{t.tk.made}</Alert>
          <p className="text-xs text-slate-700">{t.tk.onceNote}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Input readOnly value={url} dir="ltr" aria-label={t.tk.link} className="min-w-72 flex-1" data-testid="tracking-link" onFocus={(e) => e.currentTarget.select()} />
            <Button variant="secondary" onClick={() => { void navigator.clipboard?.writeText(url).then(() => setCopied(true)); }}>
              <Copy className="size-4" aria-hidden />{copied ? t.sh.copied : t.sh.copy}
            </Button>
            <a href={`https://wa.me/?text=${encodeURIComponent(text)}`} target="_blank" rel="noopener noreferrer"
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-300 px-3 text-sm font-medium text-navy-800 hover:bg-slate-50">
              <MessageCircle className="size-4" aria-hidden />{t.rd.whatsapp}
            </a>
            <a href={`mailto:?subject=${encodeURIComponent(t.tk.subject)}&body=${encodeURIComponent(text)}`}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-300 px-3 text-sm font-medium text-navy-800 hover:bg-slate-50">
              <Mail className="size-4" aria-hidden />{t.rd.email}
            </a>
          </div>
        </div>
      )}
      <p className="text-sm text-slate-800" data-testid="tracking-state">
        {!info ? t.tk.none
          : info.expired ? fmt(t.tk.expired, { date: day(info.expiresAt.slice(0, 10), locale) })
          : fmt(t.tk.active, { date: day(info.expiresAt.slice(0, 10), locale), name: info.createdByName ?? "—" })}
        {info && <> · {info.views === 0 ? t.tk.notOpened
          : fmt(t.tk.views, { n: String(info.views), date: info.lastViewedAt ? day(info.lastViewedAt.slice(0, 10), locale) : "—" })}</>}
      </p>
      {canEdit && (
        <div className="flex flex-wrap items-end gap-2">
          <Field label={t.tk.days} htmlFor={`${uid}-d`}>
            <Select id={`${uid}-d`} value={days} onChange={(e) => setDays(e.target.value)}>
              {["30", "90", "180", "365"].map((d) => <option key={d} value={d}>{fmt(t.sh.dayN, { n: d })}</option>)}
            </Select>
          </Field>
          <Button onClick={() => void create()} loading={busy} data-testid="tracking-create">{live ? t.tk.replace : t.tk.create}</Button>
          {live && <ConfirmButton label={t.tk.revoke} confirm={t.tk.revokeConfirm} onConfirm={() => void revoke()} busy={busy} />}
        </div>
      )}
      {canEdit && live && <p className="text-xs text-slate-600">{t.tk.replaceNote}</p>}
    </Card>
  );
}
