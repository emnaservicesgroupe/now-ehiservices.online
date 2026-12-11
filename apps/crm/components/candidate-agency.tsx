"use client";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import Link from "next/link";
import { Alert, Button, Card, Field, Input, Select, StatusChip } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { newKey } from "@/lib/applications";
import { STATUS_TONE, type Agency, type CandidateAgency as Linked } from "@/lib/agencies";

/**
 * The agency a candidate came through (blueprint §10). A candidate from an agency is reached through the agency,
 * so the CRM refuses personal contacts for them. Linking needs an active agency; switching back to direct is the owner's.
 */
export function CandidateAgency({ candidateId, canEdit, onChanged }: { candidateId: string; canEdit: boolean; onChanged?: () => void }) {
  const { t, f } = useI18n();
  const { can, state } = useAuth();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const uid = useId();
  const [linked, setLinked] = useState<Linked | undefined>(undefined);
  const [options, setOptions] = useState<Agency[] | null>(null);
  const [pick, setPick] = useState("");
  const [reason, setReason] = useState("");
  const [unlinking, setUnlinking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setLinked((await api<{ agency: Linked }>(`/api/v1/candidates/${candidateId}/agency`)).agency); }
    catch (e) { setError(errorMessage(t, e)); setLinked(null); }
  }, [candidateId, t]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (linked !== null || !canEdit || !can("agency:view")) return;
    api<{ items: Agency[] }>("/api/v1/agencies?status=active&limit=200").then((r) => setOptions(r.items)).catch(() => setOptions([]));
  }, [linked, canEdit, can]);

  async function save(agencyId: string | null, why?: string) {
    setBusy(true); setError(null); setOk(null);
    try {
      const r = await api<{ agency: Linked }>(`/api/v1/candidates/${candidateId}/agency`, { method: "POST", idempotencyKey: newKey(), body: { agencyId, ...(why ? { reason: why } : {}) } });
      setLinked(r.agency); setPick(""); setReason(""); setUnlinking(false); setOk(t.ag.linkedOk); onChanged?.();
    } catch (e) { setError(errorMessage(t, e)); }
    finally { setBusy(false); }
  }

  if (linked === undefined) return null;
  return (
    <Card className="p-4 sm:p-6" data-testid="candidate-agency">
      <h2 className="text-base font-semibold text-navy-900">{t.ag.candTitle}</h2>
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      {ok && <div className="mt-2" aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {linked ? (
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            {can("agency:view") && linked.contactsVisible
              ? <Link href={`/agencies/${linked.id}`} className="font-medium text-navy-900 underline-offset-2 hover:underline">{linked.name}</Link>
              : <span className="font-medium text-navy-900">{linked.name}</span>}
            <span className="text-sm text-slate-600">{linked.country}</span>
            <StatusChip tone={STATUS_TONE[linked.status]}>{t.ag.status[linked.status]}</StatusChip>
          </div>
          <p className="text-sm text-slate-700">{t.ag.through}{linked.responsibleName ? ` ${f(t.ag.responsible, { name: linked.responsibleName })}` : ""}</p>
          {linked.contactsVisible ? (
            <dl className="grid gap-1 text-sm sm:grid-cols-3">
              {linked.phone && <div><dt className="text-slate-500">{t.ag.phone}</dt><dd dir="ltr" className="text-start">{linked.phone}</dd></div>}
              {linked.whatsapp && <div><dt className="text-slate-500">{t.ag.whatsapp}</dt><dd dir="ltr" className="text-start">{linked.whatsapp}</dd></div>}
              {linked.email && <div><dt className="text-slate-500">{t.ag.email}</dt><dd dir="ltr" className="text-start">{linked.email}</dd></div>}
            </dl>
          ) : <p className="text-sm text-slate-600">{t.ag.contactsHidden}</p>}
          {isOwner && !unlinking && <Button variant="ghost" size="sm" onClick={() => setUnlinking(true)}>{t.ag.unlink}</Button>}
          {isOwner && unlinking && (
            <form onSubmit={(e: FormEvent) => { e.preventDefault(); void save(null, reason.trim()); }} className="flex flex-wrap items-end gap-2" noValidate>
              <Field label={t.ag.reason} htmlFor={`${uid}-r`}><Input id={`${uid}-r`} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} /></Field>
              <Button type="submit" loading={busy} disabled={reason.trim().length < 3}>{t.ag.unlink}</Button>
              <Button type="button" variant="ghost" onClick={() => setUnlinking(false)}>{t.common.cancel}</Button>
            </form>
          )}
        </div>
      ) : (
        <div className="mt-2 space-y-2">
          <p className="text-sm text-slate-700">{t.ag.direct}</p>
          {canEdit && options && (options.length === 0 ? <p className="text-sm text-slate-600">{t.ag.noActive}</p> : (
            <form onSubmit={(e: FormEvent) => { e.preventDefault(); if (pick) void save(pick); }} className="flex flex-wrap items-end gap-2" noValidate>
              <Field label={t.ag.choose} htmlFor={`${uid}-a`}>
                <Select id={`${uid}-a`} value={pick} onChange={(e) => setPick(e.target.value)}>
                  <option value="">—</option>
                  {options.map((o) => <option key={o.id} value={o.id}>{o.name} ({o.country})</option>)}
                </Select>
              </Field>
              <Button type="submit" variant="secondary" loading={busy} disabled={!pick}>{t.ag.linkBtn}</Button>
              <p className="w-full text-xs text-slate-500">{t.ag.activeOnly}</p>
            </form>
          ))}
        </div>
      )}
    </Card>
  );
}
