"use client";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import Link from "next/link";
import { Alert, Button, Card, Field, Input, Select, StatusChip } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { newKey } from "@/lib/applications";
import { day, money } from "@/lib/prices";
import type { Agency, AgencyDeal, AgencyTerms } from "@/lib/agencies";
import { DateInput } from "@/components/date-input";

const today = () => new Date().toISOString().slice(0, 10);

/** Main agency and sub-agencies (item 4). Staff open sub-agencies from here; moving one is the owner's, with a reason. */
export function AgencyStructure({ agency, onChanged }: { agency: Agency; onChanged: () => void }) {
  const { t } = useI18n();
  const { can, state } = useAuth();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const uid = useId();
  const [subs, setSubs] = useState<Agency[]>([]);
  const [mains, setMains] = useState<Agency[] | null>(null);
  const [to, setTo] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  useEffect(() => {
    if (agency.parent) { setSubs([]); return; }
    api<{ items: Agency[] }>(`/api/v1/agencies?parent=${agency.id}&limit=200`).then((r) => setSubs(r.items)).catch(() => setSubs([]));
  }, [agency.id, agency.parent]);
  const canMove = can("agency:update") && (isOwner || !agency.parent) && agency.subAgencyCount === 0;
  async function openMove() {
    try { setMains((await api<{ items: Agency[] }>("/api/v1/agencies?limit=200")).items.filter((x) => !x.parent && x.id !== agency.id)); }
    catch (e) { setError(errorMessage(t, e)); }
  }
  async function move(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setOk(null);
    try {
      await api(`/api/v1/agencies/${agency.id}/parent`, { method: "POST", body: { parentAgencyId: to || null, ...(reason.trim() ? { reason: reason.trim() } : {}) } });
      setMains(null); setReason(""); setOk(t.ad.moved); onChanged();
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }

  return (
    <Card className="p-4 sm:p-6" data-testid="agency-structure">
      <h2 className="text-base font-semibold text-navy-900">{t.ad.structure}</h2>
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      {ok && <div className="mt-2" aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {agency.parent ? (
        <p className="mt-2 text-sm text-slate-800">{fmt(t.ad.subOf, { name: "" }).trim()} <Link href={`/agencies/${agency.parent.id}`} className="font-medium text-navy-900 underline">{agency.parent.name}</Link></p>
      ) : (
        <div className="mt-2 space-y-2">
          <p className="text-sm text-slate-800">{t.ad.isMain}</p>
          {subs.length === 0 ? <p className="text-sm text-slate-600">{t.ad.noSubs}</p> : (
            <>
              <p className="text-sm font-medium text-navy-900">{fmt(t.ad.subs, { n: String(subs.length) })}</p>
              <ul className="divide-y divide-slate-100" data-testid="sub-agencies">
                {subs.map((s) => <li key={s.id} className="py-1.5 text-sm"><Link href={`/agencies/${s.id}`} className="font-medium text-navy-900 underline-offset-2 hover:underline">{s.name}</Link>{s.owner && <span className="text-slate-600"> · {s.owner.name}</span>}</li>)}
              </ul>
            </>
          )}
          {can("agency:create") && agency.status !== "archived" && <Link href={`/agencies?parent=${agency.id}`} className="inline-flex min-h-11 items-center text-sm font-medium text-navy-700 underline">{t.ad.addSub}</Link>}
        </div>
      )}
      {canMove && mains === null && <div className="mt-2"><Button variant="ghost" size="sm" onClick={() => void openMove()}>{t.ad.moveTo}</Button></div>}
      {mains && (
        <form onSubmit={move} className="mt-3 grid gap-3 sm:grid-cols-3" noValidate>
          <Field label={t.ad.under} htmlFor={`${uid}-to`}>
            <Select id={`${uid}-to`} value={to} onChange={(e) => setTo(e.target.value)}>
              <option value="">{t.ad.makeMain}</option>
              {mains.map((m) => <option key={m.id} value={m.id}>{m.name} ({m.country})</option>)}
            </Select>
          </Field>
          {agency.parent && <Field label={t.ad.reason} htmlFor={`${uid}-r`}><Input id={`${uid}-r`} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} /></Field>}
          {agency.parent && <p className="text-xs text-slate-600 sm:col-span-3">{t.ad.moveOwner}</p>}
          <div className="flex gap-2 sm:col-span-3">
            <Button type="submit" loading={busy} disabled={(to || null) === (agency.parent?.id ?? null) || (!!agency.parent && reason.trim().length < 3)}>{t.ad.move}</Button>
            <Button variant="ghost" onClick={() => setMains(null)}>{t.common.cancel}</Button>
          </div>
        </form>
      )}
    </Card>
  );
}

const EMPTY_DEAL = { buyPrice: "", sellPrice: "", currency: "EUR", advance: "", fullPaymentDays: "30", validFrom: "", notes: "" };

/** The agency deal: owner sets it; the owner and sale-price viewers see amounts. */
export function AgencyDeals({ agency }: { agency: Agency }) {
  const { t, locale } = useI18n();
  const { state } = useAuth();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const uid = useId();
  const [items, setItems] = useState<AgencyDeal[] | null | "hidden">(null);
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ ...EMPTY_DEAL });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof EMPTY_DEAL) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  useEffect(() => {
    api<{ items: AgencyDeal[] }>(`/api/v1/agencies/${agency.id}/deals`).then((r) => setItems(r.items)).catch(() => setItems("hidden"));
  }, [agency.id]);
  if (items === null) return null;
  if (items === "hidden") return <Card className="p-4 sm:p-6" data-testid="agency-deal"><h2 className="text-base font-semibold text-navy-900">{t.ad.deals}</h2><p className="mt-2 text-sm text-slate-600">{t.ad.dealHidden}</p></Card>;
  const now = items.find((d) => d.validFrom <= today() && (!d.validTo || d.validTo >= today()));

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setErrors({});
    try {
      const body: Record<string, string | number> = { buyPrice: f.buyPrice.trim(), currency: f.currency.trim(), fullPaymentDays: Number(f.fullPaymentDays || "30") };
      for (const k of ["sellPrice", "advance", "validFrom", "notes"] as const) { const v = f[k].trim(); if (v) body[k] = v; }
      setItems((await api<{ items: AgencyDeal[] }>(`/api/v1/agencies/${agency.id}/deals`, { method: "POST", body, idempotencyKey: newKey() })).items);
      setOpen(false); setF({ ...EMPTY_DEAL });
    } catch (err) { setError(errorMessage(t, err)); setErrors(fieldErrors(err)); } finally { setBusy(false); }
  }

  return (
    <Card className="p-4 sm:p-6" data-testid="agency-deal">
      <h2 className="text-base font-semibold text-navy-900">{t.ad.deals}</h2>
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      {now ? (
        <div className="mt-2 space-y-0.5 text-sm text-slate-800">
          <p className="text-base font-semibold text-navy-900" dir="auto">{fmt(t.ad.buyLine, { amount: money(now.buyPrice, now.currency) })}</p>
          {now.sellPrice && <p>{fmt(t.ad.sellLine, { amount: money(now.sellPrice, now.currency) })}</p>}
          {now.advance && Number(now.advance) > 0 && <p>{fmt(t.ad.advLine, { amount: money(now.advance, now.currency) })}</p>}
          <p>{fmt(t.ad.daysLine, { n: String(now.fullPaymentDays) })}</p>
        </div>
      ) : <div className="mt-2"><StatusChip tone="warning">{t.ad.noDeal}</StatusChip></div>}
      {isOwner && !open && <div className="mt-2"><Button variant="ghost" size="sm" onClick={() => { setOpen(true); setF({ ...EMPTY_DEAL, currency: now?.currency ?? "EUR" }); }}>{now ? t.ad.newDeal : t.ad.setDeal}</Button></div>}
      {open && (
        <form onSubmit={save} className="mt-3 grid gap-3 sm:grid-cols-3" noValidate data-testid="agency-deal-form">
          <Field label={t.ad.buy} htmlFor={`${uid}-b`} error={errors["buyPrice"]}><Input id={`${uid}-b`} dir="ltr" inputMode="decimal" value={f.buyPrice} onChange={set("buyPrice")} /></Field>
          <Field label={t.ad.sellOpt} htmlFor={`${uid}-s`} error={errors["sellPrice"]}><Input id={`${uid}-s`} dir="ltr" inputMode="decimal" value={f.sellPrice} onChange={set("sellPrice")} /></Field>
          <Field label={t.ad.currency} htmlFor={`${uid}-c`} error={errors["currency"]}><Input id={`${uid}-c`} dir="ltr" maxLength={3} value={f.currency} onChange={set("currency")} /></Field>
          <Field label={t.ad.advOpt} htmlFor={`${uid}-a`} error={errors["advance"]}><Input id={`${uid}-a`} dir="ltr" inputMode="decimal" value={f.advance} onChange={set("advance")} /></Field>
          <Field label={t.ad.days} htmlFor={`${uid}-d`} error={errors["fullPaymentDays"]}><Input id={`${uid}-d`} dir="ltr" inputMode="numeric" value={f.fullPaymentDays} onChange={set("fullPaymentDays")} /></Field>
          <Field label={t.ad.validFrom} htmlFor={`${uid}-v`}><DateInput id={`${uid}-v`} value={f.validFrom || today()} onChange={set("validFrom")} /></Field>
          <div className="sm:col-span-3"><Field label={t.ad.notes} htmlFor={`${uid}-n`}><Input id={`${uid}-n`} value={f.notes} maxLength={500} onChange={set("notes")} /></Field></div>
          <p className="text-xs text-slate-600 sm:col-span-3">{t.ad.dealNote}</p>
          <div className="flex gap-2 sm:col-span-3">
            <Button type="submit" loading={busy} disabled={!f.buyPrice.trim()}>{t.common.save}</Button>
            <Button variant="ghost" onClick={() => setOpen(false)}>{t.common.cancel}</Button>
          </div>
        </form>
      )}
      {items.length > 0 && (
        <details className="mt-3 text-xs text-slate-700">
          <summary className="cursor-pointer">{t.ad.history}</summary>
          <ul className="mt-1 space-y-0.5">
            {items.map((d) => <li key={d.id}><span dir="ltr">{money(d.buyPrice, d.currency)}</span>{" · "}{day(d.validFrom, locale)} → {d.validTo ? day(d.validTo, locale) : t.pr.openEnded}{d.createdByName ? ` · ${d.createdByName}` : ""}</li>)}
          </ul>
        </details>
      )}
    </Card>
  );
}

/** The agency deal kept on one candidate: what the agency owes, what it paid (confirmed), and the full-payment date. */
export function CandidateAgencyTerms({ candidateId, canEdit }: { candidateId: string; canEdit: boolean }) {
  const { t, locale } = useI18n();
  const { state } = useAuth();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const uid = useId();
  const [terms, setTerms] = useState<AgencyTerms | null | undefined>(undefined);
  const [mode, setMode] = useState<"" | "due" | "fix">("");
  const [due, setDue] = useState({ date: "", reason: "" });
  const [fix, setFix] = useState({ buyPrice: "", sellPrice: "", advance: "", currency: "EUR", reason: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setTerms((await api<{ terms: AgencyTerms | null }>(`/api/v1/candidates/${candidateId}/agency-terms`)).terms); } catch { setTerms(null); }
  }, [candidateId]);
  useEffect(() => { void load(); }, [load]);
  if (!terms) return null;

  async function send(url: string, body: Record<string, string>, msg: string) {
    setBusy(true); setError(null); setOk(null);
    try { setTerms((await api<{ terms: AgencyTerms }>(url, { method: "POST", body })).terms); setMode(""); setOk(msg); }
    catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }
  const m = (v: string | null) => money(v, terms.currency);

  return (
    <Card className="p-4 sm:p-6" data-testid="agency-terms">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-navy-900">{t.ad.termsTitle}</h2>
        {terms.paidInFull ? <StatusChip tone="success">{t.ad.paidInFull}</StatusChip> : terms.overdue ? <StatusChip tone="danger">{t.ad.overdue}</StatusChip> : null}
      </div>
      <p className="mt-1 text-sm text-slate-700"><bdi>{terms.agency.name}</bdi>{terms.parentName ? ` · ${fmt(t.ad.subOf, { name: terms.parentName })}` : ""}</p>
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      {ok && <div className="mt-2" aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {terms.state === "unset" && <p className="mt-2"><StatusChip tone="warning">{t.ad.termsUnset}</StatusChip></p>}
      {terms.state === "hidden" && <p className="mt-2 text-sm text-slate-600">{t.ad.termsHidden}</p>}
      {terms.state === "set" && (
        <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-4">
          <div><dt className="text-slate-600">{t.ad.buy}</dt><dd className="font-semibold text-navy-900" dir="ltr" data-testid="terms-buy">{m(terms.buyPrice)}</dd></div>
          <div><dt className="text-slate-600">{t.ad.sell}</dt><dd dir="ltr">{m(terms.sellPrice)}</dd></div>
          <div><dt className="text-slate-600">{t.ad.paid}</dt><dd dir="ltr" data-testid="terms-paid">{m(terms.paid)}</dd></div>
          <div><dt className="text-slate-600">{t.ad.balance}</dt><dd className="font-semibold text-navy-900" dir="ltr" data-testid="terms-balance">{m(terms.balance)}</dd></div>
          {terms.advance && Number(terms.advance) > 0 && <div><dt className="text-slate-600">{t.ad.advance}</dt><dd dir="ltr">{m(terms.advance)}</dd></div>}
        </dl>
      )}
      {terms.fullPaymentDue && <p className="mt-2 text-sm text-slate-800" data-testid="terms-due">{t.ad.due}: {day(terms.fullPaymentDue, locale)}</p>}
      {terms.reason && <p className="text-xs text-slate-600">{terms.reason}{terms.setByName ? ` · ${terms.setByName}` : ""}</p>}
      {terms.state === "set" && <p className="mt-1 text-xs text-slate-500">{t.ad.paidNote}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        {canEdit && terms.state !== "unset" && mode !== "due" && <Button variant="ghost" size="sm" onClick={() => { setMode("due"); setDue({ date: terms.fullPaymentDue ?? today(), reason: "" }); }}>{t.ad.moveDue}</Button>}
        {isOwner && mode !== "fix" && <Button variant="ghost" size="sm" onClick={() => { setMode("fix"); setFix({ buyPrice: terms.buyPrice ?? "", sellPrice: terms.sellPrice ?? "", advance: terms.advance ?? "", currency: terms.currency ?? "EUR", reason: "" }); }}>{t.ad.fixTerms}</Button>}
      </div>
      {mode === "due" && (
        <form className="mt-3 grid gap-3 sm:grid-cols-3" noValidate onSubmit={(e) => { e.preventDefault(); void send(`/api/v1/candidates/${candidateId}/agency-terms/due`, { fullPaymentDue: due.date, reason: due.reason.trim() }, t.ad.dueSaved); }}>
          <Field label={t.ad.due} htmlFor={`${uid}-dd`}><DateInput id={`${uid}-dd`} value={due.date} onChange={(e) => setDue({ ...due, date: e.target.value })} /></Field>
          <Field label={t.ad.reason} htmlFor={`${uid}-dr`}><Input id={`${uid}-dr`} value={due.reason} maxLength={500} onChange={(e) => setDue({ ...due, reason: e.target.value })} /></Field>
          <div className="flex items-end gap-2">
            <Button type="submit" loading={busy} disabled={!due.date || due.reason.trim().length < 3}>{t.common.save}</Button>
            <Button variant="ghost" onClick={() => setMode("")}>{t.common.cancel}</Button>
          </div>
        </form>
      )}
      {mode === "fix" && (
        <form className="mt-3 grid gap-3 sm:grid-cols-3" noValidate onSubmit={(e) => {
          e.preventDefault();
          const body: Record<string, string> = { buyPrice: fix.buyPrice.trim(), currency: fix.currency.trim(), reason: fix.reason.trim() };
          if (fix.sellPrice.trim()) body["sellPrice"] = fix.sellPrice.trim();
          if (fix.advance.trim()) body["advance"] = fix.advance.trim();
          void send(`/api/v1/candidates/${candidateId}/agency-terms`, body, t.ad.termsSaved);
        }}>
          <Field label={t.ad.buy} htmlFor={`${uid}-fb`}><Input id={`${uid}-fb`} dir="ltr" inputMode="decimal" value={fix.buyPrice} onChange={(e) => setFix({ ...fix, buyPrice: e.target.value })} /></Field>
          <Field label={t.ad.sellOpt} htmlFor={`${uid}-fs`}><Input id={`${uid}-fs`} dir="ltr" inputMode="decimal" value={fix.sellPrice} onChange={(e) => setFix({ ...fix, sellPrice: e.target.value })} /></Field>
          <Field label={t.ad.advOpt} htmlFor={`${uid}-fa`}><Input id={`${uid}-fa`} dir="ltr" inputMode="decimal" value={fix.advance} onChange={(e) => setFix({ ...fix, advance: e.target.value })} /></Field>
          <Field label={t.ad.currency} htmlFor={`${uid}-fc`}><Input id={`${uid}-fc`} dir="ltr" maxLength={3} value={fix.currency} onChange={(e) => setFix({ ...fix, currency: e.target.value })} /></Field>
          <div className="sm:col-span-2"><Field label={t.ad.reason} htmlFor={`${uid}-fr`}><Input id={`${uid}-fr`} value={fix.reason} maxLength={500} onChange={(e) => setFix({ ...fix, reason: e.target.value })} /></Field></div>
          <div className="flex gap-2 sm:col-span-3">
            <Button type="submit" loading={busy} disabled={!fix.buyPrice.trim() || fix.reason.trim().length < 3}>{t.common.save}</Button>
            <Button variant="ghost" onClick={() => setMode("")}>{t.common.cancel}</Button>
          </div>
        </form>
      )}
    </Card>
  );
}
