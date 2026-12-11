"use client";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { Alert, Button, Card, Field, Input, Select, StatusChip } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage } from "@/lib/errors";
import { day, money } from "@/lib/prices";
import type { CandidateSource as Source } from "@/lib/recruiters";

type Option = { id: string; name: string; country: string | null };

/**
 * Where a candidate came from: directly, an agency (its own card), a recruitment company (paid per candidate, the deal
 * in force when linked is kept) or a direct employer (no recruitment cost). Staff set the source of a direct candidate;
 * changing a source that is set, and correcting a cost, are the owner's, with a reason.
 */
export function CandidateSource({ candidateId, legalEntityId, canEdit }: { candidateId: string; legalEntityId: string; canEdit: boolean }) {
  const { t, locale } = useI18n();
  const { state } = useAuth();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const uid = useId();
  const [src, setSrc] = useState<Source | null>(null);
  const [editing, setEditing] = useState(false);
  const [kind, setKind] = useState<"direct" | "recruiter" | "employer">("recruiter");
  const [partner, setPartner] = useState("");
  const [reason, setReason] = useState("");
  const [recruiters, setRecruiters] = useState<Option[]>([]);
  const [employers, setEmployers] = useState<Option[]>([]);
  const [fixing, setFixing] = useState(false);
  const [fix, setFix] = useState({ cost: "", advance: "", currency: "EUR", reason: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setSrc(await api<Source>(`/api/v1/candidates/${candidateId}/source`)); } catch (e) { setError(errorMessage(t, e)); }
  }, [candidateId, t]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!editing) return;
    api<{ items: Option[] }>(`/api/v1/recruiters/options?legalEntityId=${legalEntityId}`).then((r) => setRecruiters(r.items)).catch(() => setRecruiters([]));
    api<{ items: Option[] }>("/api/v1/employers?status=active&limit=200").then((r) => setEmployers(r.items)).catch(() => setEmployers([]));
  }, [editing, legalEntityId]);

  if (!src) return error ? <Card className="p-4"><Alert tone="danger">{error}</Alert></Card> : null;
  const isSet = src.kind === "recruiter" || src.kind === "employer";
  const mayChange = canEdit && src.kind !== "agency" && (!isSet || isOwner);
  const options = kind === "recruiter" ? recruiters : kind === "employer" ? employers : [];

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setOk(null);
    try {
      const body: Record<string, string> = { kind };
      if (kind !== "direct") body["partnerId"] = partner;
      if (reason.trim()) body["reason"] = reason.trim();
      setSrc(await api<Source>(`/api/v1/candidates/${candidateId}/source`, { method: "PUT", body }));
      setEditing(false); setPartner(""); setReason(""); setOk(t.rc.saved);
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }
  async function saveFix(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setOk(null);
    try {
      const body: Record<string, string> = { cost: fix.cost.trim(), currency: fix.currency.trim(), reason: fix.reason.trim() };
      if (fix.advance.trim()) body["advance"] = fix.advance.trim();
      setSrc(await api<Source>(`/api/v1/candidates/${candidateId}/recruitment-cost`, { method: "POST", body }));
      setFixing(false); setOk(t.rc.fixed);
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }

  return (
    <Card className="p-4 sm:p-6" data-testid="candidate-source" data-kind={src.kind}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-navy-900">{t.rc.srcTitle}</h2>
        <StatusChip tone={src.kind === "direct" ? "neutral" : src.kind === "employer" ? "success" : "info"}>{t.rc.kinds[src.kind]}</StatusChip>
      </div>
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      {ok && <div className="mt-2" aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      <div className="mt-2 space-y-1 text-sm text-slate-800">
        {src.partner && <p className="font-medium text-navy-900"><bdi>{src.partner.name}</bdi>{src.partner.country ? <span className="text-slate-600"> · {src.partner.country}</span> : null}</p>}
        {src.kind === "direct" && <p>{t.rc.directText}</p>}
        {src.kind === "agency" && <p>{t.rc.agencyText}</p>}
        {src.kind === "employer" && <p data-testid="source-free">{t.rc.employerFree}</p>}
        {src.kind === "recruiter" && src.costState === "unset" && <p><StatusChip tone="warning">{t.rc.costUnset}</StatusChip></p>}
        {src.kind === "recruiter" && src.costState === "hidden" && <p className="text-slate-600">{t.rc.costHidden}</p>}
        {src.kind === "recruiter" && src.costState === "set" && (
          <>
            <p data-testid="source-cost" dir="auto">{fmt(t.rc.costLine, { cost: money(src.cost, src.currency), advance: money(src.advance, src.currency), balance: money(src.balance, src.currency) })}</p>
            {src.balanceDue && <p className="text-xs text-slate-700">{fmt(t.rc.balanceOn, { when: t.rc.due[src.balanceDue] ?? src.balanceDue })}</p>}
            {src.costReason && <p className="text-xs text-slate-700">{src.costReason}</p>}
          </>
        )}
        {src.kind === "recruiter" && src.costSetBy && src.costSetAt && <p className="text-xs text-slate-500">{fmt(t.rc.costBy, { name: src.costSetBy, date: day(src.costSetAt.slice(0, 10), locale) })}</p>}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {mayChange && !editing && <Button variant="secondary" size="sm" onClick={() => { setEditing(true); setKind(src.kind === "recruiter" ? "employer" : "recruiter"); }}>{t.rc.change}</Button>}
        {isOwner && src.kind === "recruiter" && !fixing && <Button variant="ghost" size="sm" onClick={() => { setFixing(true); setFix({ cost: src.cost ?? "", advance: src.advance ?? "", currency: src.currency ?? "EUR", reason: "" }); }}>{t.rc.fixCost}</Button>}
      </div>
      {editing && (
        <form onSubmit={save} className="mt-3 grid gap-3 sm:grid-cols-3" noValidate data-testid="source-form">
          <Field label={t.rc.chooseKind} htmlFor={`${uid}-k`}>
            <Select id={`${uid}-k`} value={kind} onChange={(e) => { setKind(e.target.value as typeof kind); setPartner(""); }}>
              {isSet && <option value="direct">{t.rc.kinds.direct}</option>}
              <option value="recruiter">{t.rc.kinds.recruiter}</option>
              <option value="employer">{t.rc.kinds.employer}</option>
            </Select>
          </Field>
          {kind !== "direct" && (
            <Field label={kind === "recruiter" ? t.rc.choosePartner : (t.rc.kinds["employer"] ?? "")} htmlFor={`${uid}-p`}>
              <Select id={`${uid}-p`} value={partner} onChange={(e) => setPartner(e.target.value)}>
                <option value="">—</option>
                {options.map((o) => <option key={o.id} value={o.id}>{o.name}{o.country ? ` (${o.country})` : ""}</option>)}
              </Select>
            </Field>
          )}
          {isSet && <Field label={t.rc.reason} htmlFor={`${uid}-r`}><Input id={`${uid}-r`} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} /></Field>}
          {kind === "recruiter" && recruiters.length === 0 && <p className="text-xs text-slate-600 sm:col-span-3">{t.rc.noOptions}</p>}
          {isSet && <p className="text-xs text-slate-600 sm:col-span-3">{t.rc.reasonOwner}</p>}
          <div className="flex gap-2 sm:col-span-3">
            <Button type="submit" loading={busy} disabled={(kind !== "direct" && !partner) || (isSet && reason.trim().length < 3)}>{t.rc.save}</Button>
            <Button variant="ghost" onClick={() => setEditing(false)}>{t.common.cancel}</Button>
          </div>
        </form>
      )}
      {fixing && (
        <form onSubmit={saveFix} className="mt-3 grid gap-3 sm:grid-cols-4" noValidate data-testid="cost-form">
          <Field label={t.rc.cost} htmlFor={`${uid}-fc`}><Input id={`${uid}-fc`} dir="ltr" inputMode="decimal" value={fix.cost} onChange={(e) => setFix({ ...fix, cost: e.target.value })} /></Field>
          <Field label={t.rc.advanceOpt} htmlFor={`${uid}-fa`}><Input id={`${uid}-fa`} dir="ltr" inputMode="decimal" value={fix.advance} onChange={(e) => setFix({ ...fix, advance: e.target.value })} /></Field>
          <Field label={t.rc.currency} htmlFor={`${uid}-fcur`}><Input id={`${uid}-fcur`} dir="ltr" maxLength={3} value={fix.currency} onChange={(e) => setFix({ ...fix, currency: e.target.value })} /></Field>
          <Field label={t.rc.reason} htmlFor={`${uid}-fr`}><Input id={`${uid}-fr`} value={fix.reason} maxLength={500} onChange={(e) => setFix({ ...fix, reason: e.target.value })} /></Field>
          <p className="text-xs text-slate-600 sm:col-span-4">{t.rc.fixNote}</p>
          <div className="flex gap-2 sm:col-span-4">
            <Button type="submit" loading={busy} disabled={!fix.cost.trim() || fix.reason.trim().length < 3}>{t.common.save}</Button>
            <Button variant="ghost" onClick={() => setFixing(false)}>{t.common.cancel}</Button>
          </div>
        </form>
      )}
    </Card>
  );
}
