"use client";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { Alert, Button, Field, Input, Skeleton } from "@globe-bridge/ui";
import Link from "next/link";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage } from "@/lib/errors";
import { newKey } from "@/lib/applications";
import { money, type PriceAgreement, type PriceSuggestion } from "@/lib/prices";

type Data = { suggestion: PriceSuggestion; agreements: PriceAgreement[] };

/**
 * The application's price (blueprint §12): what the rules give now, and the saved agreement. Saving copies the rule's amount, so
 * later rule changes do not touch it. Amounts the user may not see arrive empty from the server and show as "Hidden".
 */
export function ApplicationPrice({ applicationId }: { applicationId: string }) {
  const { t, date } = useI18n();
  const { can, state } = useAuth();
  const uid = useId();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [repricing, setRepricing] = useState(false);
  const [drafted, setDrafted] = useState(false);

  const load = useCallback(async () => {
    try { setData(await api<Data>(`/api/v1/applications/${applicationId}/price`)); } catch (e) { setError(errorMessage(t, e)); }
  }, [applicationId, t]);
  useEffect(() => { void load(); }, [load]);

  async function save(e?: FormEvent) {
    e?.preventDefault();
    setBusy(true); setError(null); setOk(null);
    try {
      const r = await api<{ agreements: PriceAgreement[] }>(`/api/v1/applications/${applicationId}/price`,
        { method: "POST", body: reason.trim() ? { reason: reason.trim() } : {}, idempotencyKey: newKey() });
      setData((d) => (d ? { ...d, agreements: r.agreements } : d)); setOk(t.pr.savedOk); setRepricing(false); setReason("");
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }

  // A draft invoice (sale) or supplier bill (paid employer cost) prefilled from the saved price; approval and posting happen on the finance page.
  async function draft(side: "sale" | "cost") {
    setBusy(true); setError(null); setOk(null);
    try {
      await api("/api/v1/finance/documents/from-price", { method: "POST", body: { applicationId, side }, idempotencyKey: newKey() });
      setOk(t.fi.drafted); setDrafted(true);
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }

  if (!data) return error ? <Alert tone="danger">{error}</Alert> : <Skeleton className="h-16" />;
  const { suggestion: s, agreements } = data;
  const current = agreements.find((a) => a.current) ?? null;
  const earlier = agreements.filter((a) => !a.current);

  const sideText = (x: PriceSuggestion["sale"], kind: "sale" | "cost") => {
    if (x.state === "none" && kind === "sale") return t.pr.noAgency;
    if (x.state === "none") return t.pr.notSet;
    if (x.state === "conflict") return t.pr.conflict;
    if (x.visible === false) return t.pr.hidden;
    if (x.state === "free") return `${t.pr.freeLabel} (${x.currency})`;
    return money(x.amount ?? null, x.currency ?? null);
  };
  const savedSale = (a: PriceAgreement) => a.sale.state === "none" ? t.pr.noAgency : a.sale.state === "unset" ? t.pr.notSet
    : !a.sale.visible ? t.pr.hidden : money(a.sale.amount, a.sale.currency);
  const savedCost = (a: PriceAgreement) => a.cost.state === "unset" ? t.pr.notSet : !a.cost.visible ? t.pr.hidden
    : a.cost.state === "free" ? `${t.pr.freeLabel} (${a.cost.currency})` : money(a.cost.amount, a.cost.currency);
  const margin = (a: PriceAgreement) => a.margin.state === "ok" ? money(a.margin.amount, a.margin.currency)
    : a.margin.state === "incomplete" ? t.pr.marginIncomplete : a.margin.state === "currency_mismatch" ? t.pr.marginCurrency : null;
  const row = (label: string, value: string, extra?: string) => (
    <div className="flex flex-wrap justify-between gap-2 py-1 text-sm">
      <dt className="text-slate-700">{label}</dt>
      <dd className="font-semibold text-navy-900"><bdi dir="ltr">{value}</bdi>{extra ? <span className="ms-1 text-xs font-normal text-slate-600">({extra})</span> : null}</dd>
    </div>
  );
  const conflict = s.sale.state === "conflict" || s.cost.state === "conflict";
  const hiddenAny = s.sale.visible === false || s.cost.visible === false;

  return (
    <div className="space-y-3" data-testid="application-price">
      {error && <Alert tone="danger">{error}</Alert>}
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {current ? (
        <div>
          <h3 className="text-sm font-semibold text-navy-900">{t.pr.savedTitle}</h3>
          <dl className="divide-y divide-slate-100">
            {row(t.pr.saleLabel, savedSale(current), current.sale.overridden ? t.pr.overridden : undefined)}
            {row(t.pr.costLabel, savedCost(current), current.cost.overridden ? t.pr.overridden : undefined)}
            {margin(current) && row(t.pr.marginLabel, margin(current)!)}
          </dl>
          {margin(current) && <p className="text-xs text-slate-600">{t.pr.marginNote}</p>}
          <p className="mt-1 text-xs text-slate-600">{fmt(t.pr.by, { name: current.createdByName ?? "—", date: date(current.createdAt) })}{current.reason ? ` · ${current.reason}` : ""}</p>
          {can("ledger:create") && (
            <div className="mt-2 flex flex-wrap gap-2">
              {current.sale.state === "priced" && current.sale.visible && <Button variant="secondary" loading={busy} onClick={() => void draft("sale")}>{t.fi.draftInvoice}</Button>}
              {current.cost.state === "paid" && current.cost.visible && <Button variant="ghost" loading={busy} onClick={() => void draft("cost")}>{t.fi.draftBill}</Button>}
            </div>
          )}
          {drafted && <p className="mt-1 text-sm"><Link className="font-medium text-navy-900 underline" href="/finance">{t.fi.openFinance}</Link></p>}
        </div>
      ) : (
        <div>
          <h3 className="text-sm font-semibold text-navy-900">{t.pr.suggestedTitle}</h3>
          <dl className="divide-y divide-slate-100">
            {row(t.pr.saleLabel, sideText(s.sale, "sale"))}
            {row(t.pr.costLabel, sideText(s.cost, "cost"))}
          </dl>
          {hiddenAny && <p className="text-xs text-slate-600">{t.pr.hiddenNote}</p>}
          {can("application:update") && <Button className="mt-2" variant="secondary" loading={busy} disabled={conflict} onClick={() => void save()}>{t.pr.save}</Button>}
        </div>
      )}
      {current && isOwner && !repricing && (
        <div className="space-y-1">
          <p className="text-xs text-slate-700">{t.pr.suggestedTitle}: {t.pr.saleLabel} <bdi dir="ltr">{sideText(s.sale, "sale")}</bdi> · {t.pr.costLabel} <bdi dir="ltr">{sideText(s.cost, "cost")}</bdi></p>
          <Button variant="ghost" onClick={() => setRepricing(true)}>{t.pr.reprice}</Button>
        </div>
      )}
      {current && isOwner && repricing && (
        <form onSubmit={save} className="flex flex-wrap items-end gap-2">
          <Field label={t.pr.repriceReason} htmlFor={`${uid}-r`} hint={t.pr.repriceNote}>
            <Input id={`${uid}-r`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} required />
          </Field>
          <Button type="submit" loading={busy} disabled={!reason.trim() || conflict}>{t.pr.reprice}</Button>
          <Button variant="ghost" onClick={() => setRepricing(false)}>{t.common.cancel}</Button>
        </form>
      )}
      {earlier.length > 0 && (
        <details>
          <summary className="min-h-11 cursor-pointer py-2 text-sm font-medium text-navy-900">{t.pr.previous}</summary>
          <ul className="space-y-1">
            {earlier.map((a) => (
              <li key={a.id} className="text-xs text-slate-700">
                {t.pr.saleLabel} <bdi dir="ltr">{savedSale(a)}</bdi> · {t.pr.costLabel} <bdi dir="ltr">{savedCost(a)}</bdi> · {fmt(t.pr.by, { name: a.createdByName ?? "—", date: date(a.createdAt) })}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
