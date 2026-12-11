"use client";
import { useId, useRef, useState } from "react";
import { Alert, Button, Field, Input, Select, StatusChip } from "@globe-bridge/ui";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { ApiError } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { day } from "@/lib/prices";
import type { PortalRequest } from "@/lib/shares";

const STATE_TONE = { pending: "warning", needs_info: "attention", approved: "success", rejected: "neutral" } as const;
const REVIEW_TONE = { pending: "info", needs_replacement: "attention", accepted: "success", rejected: "danger", blocked: "danger" } as const;
const KINDS = ["contract", "visa", "work_permit", "other"] as const;

async function call(url: string, init: RequestInit): Promise<any> {
  const res = await fetch(url, { credentials: "omit", cache: "no-store", ...init });
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: { code?: string } } | null;
    throw new ApiError(res.status, body?.error?.code ?? "generic", "portal");
  }
  return res.json();
}

/** On the employer's shared page: select a candidate, follow the answer, and send the contract or visa once approved. */
export function PortalActions({ link, candidateId, request, onChange }: {
  link: string; candidateId: string; request: PortalRequest | undefined; onChange: () => void;
}) {
  const { t, locale } = useI18n();
  const uid = useId();
  const base = `/api/v1/public/shares/${encodeURIComponent(link)}`;
  const [asking, setAsking] = useState(false);
  const [comment, setComment] = useState("");
  const [kind, setKind] = useState<(typeof KINDS)[number]>("contract");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  async function select() {
    setBusy(true); setError(null);
    try {
      await call(`${base}/select`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ candidateId, ...(comment.trim() ? { comment: comment.trim() } : {}) }) });
      setAsking(false); onChange();
    } catch (e) { setError(errorMessage(t, e)); } finally { setBusy(false); }
  }

  async function upload() {
    const file = fileRef.current?.files?.[0];
    if (!file || !request) return;
    setBusy(true); setError(null); setSent(false);
    try {
      await call(`${base}/requests/${request.id}/documents?kind=${kind}&fileName=${encodeURIComponent(file.name.slice(0, 160))}`,
        { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file });
      if (fileRef.current) fileRef.current.value = "";
      setSent(true); onChange();
    } catch (e) { setError(errorMessage(t, e)); } finally { setBusy(false); }
  }

  if (!request) {
    return (
      <div className="space-y-2 border-t border-slate-100 pt-3" data-testid="portal-select-box">
        {error && <Alert tone="danger">{error}</Alert>}
        {asking ? (
          <>
            <Field label={t.ep.comment} htmlFor={`${uid}-c`}><Input id={`${uid}-c`} value={comment} maxLength={1000} onChange={(e) => setComment(e.target.value)} /></Field>
            <div className="flex flex-wrap gap-2">
              <Button loading={busy} onClick={() => void select()} data-testid="portal-select-confirm">{t.ep.confirm}</Button>
              <Button variant="ghost" onClick={() => setAsking(false)}>{t.common.cancel}</Button>
            </div>
          </>
        ) : <Button variant="secondary" onClick={() => setAsking(true)} data-testid="portal-select">{t.ep.select}</Button>}
      </div>
    );
  }

  return (
    <div className="space-y-2 border-t border-slate-100 pt-3" data-testid="portal-request" data-state={request.state}>
      <div className="flex flex-wrap items-center gap-2">
        <StatusChip tone={STATE_TONE[request.state]}>{t.ep.states[request.state]}</StatusChip>
        <span className="text-xs text-slate-600">{fmt(t.ep.since, { date: day(request.createdAt.slice(0, 10), locale) })}</span>
      </div>
      <p className="text-xs text-slate-700">{t.ep.stateHelp[request.state]}</p>
      {request.documents.length > 0 && (
        <ul className="space-y-1 text-xs" data-testid="portal-documents">
          {request.documents.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-navy-900">{t.ep.kinds[d.kind]} v{d.version}</span>
              <StatusChip tone={REVIEW_TONE[d.review]}>{t.ep.review[d.review]}</StatusChip>
            </li>
          ))}
        </ul>
      )}
      {error && <Alert tone="danger">{error}</Alert>}
      {sent && <Alert tone="success">{t.ep.sent}</Alert>}
      {request.canUpload && (
        <div className="grid gap-2 rounded-md bg-slate-50 p-3" data-testid="portal-upload">
          <Field label={t.ep.kind} htmlFor={`${uid}-k`}>
            <Select id={`${uid}-k`} value={kind} onChange={(e) => setKind(e.target.value as (typeof KINDS)[number])}>
              {KINDS.map((k) => <option key={k} value={k}>{t.ep.kinds[k]}</option>)}
            </Select>
          </Field>
          <Field label={t.ep.file} hint={t.ep.fileHint} htmlFor={`${uid}-f`}>
            <input id={`${uid}-f`} ref={fileRef} type="file" accept="application/pdf,image/jpeg,image/png" className="block w-full text-sm" />
          </Field>
          <Button loading={busy} onClick={() => void upload()} data-testid="portal-upload-send">{t.ep.send}</Button>
        </div>
      )}
    </div>
  );
}
