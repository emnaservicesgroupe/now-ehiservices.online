"use client";
import Link from "next/link";
import { useCallback, useEffect, useId, useMemo, useState, type FormEvent } from "react";
import { Alert, Button, Card, Field, Input, Select, StatusChip } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { newKey } from "@/lib/applications";
import { day, money } from "@/lib/prices";
import { flagEmoji } from "@/lib/flags";
import { OrderDocuments } from "@/components/order-documents";
import { PAY_METHODS, type CashAccount, type PayMethod, type Service, type ServiceOrder } from "@/lib/services";
import { DateInput } from "@/components/date-input";

const today = () => new Date().toISOString().slice(0, 10);
type MoneyForm = { amount: string; payDate: string; method: PayMethod; cashAccountId: string; reference: string };
const emptyMoney = (cash: CashAccount[]): MoneyForm => ({ amount: "", payDate: today(), method: "cash", cashAccountId: cash[0]?.id ?? "", reference: "" });
const moneyBody = (m: MoneyForm) => ({
  amount: m.amount.trim(), payDate: m.payDate, method: m.method, cashAccountId: m.cashAccountId, ...(m.reference.trim() ? { reference: m.reference.trim() } : {}),
});

/** Money fields shared by "First Advance Received" and later payments: only what was actually received. */
function MoneyFields({ value, onChange, cash, errors, idPrefix }: { value: MoneyForm; onChange: (m: MoneyForm) => void; cash: CashAccount[]; errors: Record<string, string>; idPrefix: string }) {
  const { t } = useI18n();
  const set = (k: keyof MoneyForm) => (e: { target: { value: string } }) => onChange({ ...value, [k]: e.target.value });
  return (
    <>
      <Field label={t.sv.amountReceived} htmlFor={`${idPrefix}-a`} error={errors["amount"] ?? errors["advance.amount"]}>
        <Input id={`${idPrefix}-a`} inputMode="decimal" dir="ltr" value={value.amount} onChange={set("amount")} placeholder="0" />
      </Field>
      <Field label={t.sv.payDate} htmlFor={`${idPrefix}-d`}><DateInput id={`${idPrefix}-d`} value={value.payDate} onChange={set("payDate")} /></Field>
      <Field label={t.sv.method} htmlFor={`${idPrefix}-m`}>
        <Select id={`${idPrefix}-m`} value={value.method} onChange={set("method")}>{PAY_METHODS.map((m) => <option key={m} value={m}>{t.sv.methods[m]}</option>)}</Select>
      </Field>
      <Field label={t.sv.cashBox} htmlFor={`${idPrefix}-c`}>
        <Select id={`${idPrefix}-c`} value={value.cashAccountId} onChange={set("cashAccountId")}>{cash.map((c) => <option key={c.id} value={c.id}>{c.code} {c.name}</option>)}</Select>
      </Field>
      <Field label={t.sv.receipt} htmlFor={`${idPrefix}-r`}><Input id={`${idPrefix}-r`} value={value.reference} onChange={set("reference")} maxLength={120} /></Field>
    </>
  );
}

function OrderCard({ order, cash, canEdit, canConfirm, isOwner, onChanged }: {
  order: ServiceOrder; cash: CashAccount[]; canEdit: boolean; canConfirm: boolean; isOwner: boolean; onChanged: (o: ServiceOrder) => void;
}) {
  const { t, locale } = useI18n();
  const uid = useId();
  const [paying, setPaying] = useState(false);
  const [m, setM] = useState<MoneyForm>(emptyMoney(cash));
  const [fixing, setFixing] = useState(false);
  const [fix, setFix] = useState({ amount: "", reason: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const o = order;
  const cur = o.currency;
  const reload = async () => onChanged(await api<ServiceOrder>(`/api/v1/service-orders/${o.id}`));
  async function run(fn: () => Promise<void>) {
    setBusy(true); setError(null); setErrors({});
    try { await fn(); } catch (e) { setError(errorMessage(t, e)); setErrors(fieldErrors(e)); } finally { setBusy(false); }
  }
  const pay = (e: FormEvent) => { e.preventDefault(); void run(async () => {
    onChanged(await api<ServiceOrder>(`/api/v1/service-orders/${o.id}/payments`, { method: "POST", body: moneyBody(m), idempotencyKey: newKey() }));
    setPaying(false); setM(emptyMoney(cash));
  }); };
  const act = (action: "submit" | "cancel" | "refresh_price") => void run(async () => {
    onChanged(await api<ServiceOrder>(`/api/v1/service-orders/${o.id}/action`, { method: "POST", body: { version: o.version, action }, idempotencyKey: newKey() }));
  });
  const confirm = (pid: string, version: number) => void run(async () => {
    await api(`/api/v1/finance/payments/${pid}/action`, { method: "POST", body: { version, action: "confirm" }, idempotencyKey: newKey() });
    await reload();
  });
  const setPrice = (e: FormEvent) => { e.preventDefault(); void run(async () => {
    onChanged(await api<ServiceOrder>(`/api/v1/service-orders/${o.id}/price`, { method: "POST", body: { version: o.version, amount: fix.amount.trim(), reason: fix.reason.trim() }, idempotencyKey: newKey() }));
    setFixing(false); setFix({ amount: "", reason: "" });
  }); };
  const live = o.payments.filter((p) => p.status === "recorded" || p.status === "confirmed");
  return (
    <li className="py-4" data-testid="service-order" data-status={o.status} data-paid-in-full={o.paidInFull ? "true" : "false"}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-semibold text-navy-900">
            <span aria-hidden className="me-1">{flagEmoji(o.service.country)}</span><bdi>{o.service.name}</bdi>
            <span className="ms-2 text-xs font-normal text-slate-600" dir="ltr">{o.number}</span>
          </p>
          <p className="text-sm text-slate-700">
            {t.sv.kinds[o.service.kind]} · {o.payer === "agency" ? fmt(t.sv.paidByAgency, { name: o.agency?.name ?? "—" }) : t.sv.paidByCandidate}
            {o.responsible.name ? <> · {fmt(t.sv.responsible, { name: o.responsible.name })}</> : null}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {o.status === "draft" && <StatusChip tone="neutral">{t.sv.status.draft}</StatusChip>}
          {o.status === "cancelled" && <StatusChip tone="done">{t.sv.status.cancelled}</StatusChip>}
          {!o.priceSet && <span data-testid="price-not-set"><StatusChip tone="warning">{t.sv.priceNotSet}</StatusChip></span>}
          {o.paidInFull && <span data-testid="paid-in-full"><StatusChip tone="success">{t.sv.paidInFull}</StatusChip></span>}
          {o.status !== "cancelled" && <Link href={`/print/service-order/${o.id}?doc=agreement`} className="text-sm font-medium text-navy-700 underline" data-testid="print-agreement">{t.pt.printAgreement}</Link>}
        </div>
      </div>

      {o.priceSet && (
        <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="order-money">
          <div><dt className="text-xs text-slate-600">{t.sv.agreedPrice}</dt><dd className="font-semibold text-navy-900" dir="ltr" data-testid="agreed-price">{money(o.agreedPrice, cur)}</dd></div>
          <div><dt className="text-xs text-slate-600">{t.sv.confirmedPaid}</dt><dd className="font-semibold text-navy-900" dir="ltr" data-testid="confirmed-paid">{money(o.confirmedPaid, cur)}</dd></div>
          <div><dt className="text-xs text-slate-600">{t.sv.pendingPaid}</dt><dd className="font-semibold text-amber-800" dir="ltr" data-testid="pending-paid">{money(o.pendingPaid, cur)}</dd></div>
          <div><dt className="text-xs text-slate-600">{t.sv.remaining}</dt><dd className="font-semibold text-navy-900" dir="ltr" data-testid="remaining">{money(o.remaining, cur)}</dd></div>
        </dl>
      )}
      {o.priceSet && o.requiredAdvance && Number(o.confirmedPaid) + Number(o.pendingPaid) < Number(o.requiredAdvance) && o.status !== "cancelled" && (
        <p className="mt-2 text-sm text-amber-800">{fmt(t.sv.advanceDue, { amount: money(o.requiredAdvance, cur) })}</p>
      )}
      {!o.priceSet && <p className="mt-2 text-sm text-slate-700">{t.sv.priceNotSetBody}</p>}

      {live.length > 0 && (
        <ul className="mt-3 space-y-1 text-sm" aria-label={t.sv.payments}>
          {live.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="order-payment" data-status={p.status}>
              <span dir="ltr" className="font-medium text-navy-900">{money(p.amount, p.currency)}</span>
              <span className="text-slate-700">{day(p.payDate, locale)}{p.method ? ` · ${t.sv.methods[p.method]}` : ""}{p.reference ? <> · <bdi>{p.reference}</bdi></> : null}</span>
              <span className="text-slate-600">{fmt(t.sv.receivedBy, { name: p.receivedByName ?? "—" })}{p.createdByName && p.createdByName !== p.receivedByName ? ` · ${fmt(t.sv.enteredBy, { name: p.createdByName })}` : ""}</span>
              {p.status === "confirmed"
                ? <StatusChip tone="success">{fmt(t.sv.confirmedBy, { name: p.confirmedByName ?? "—" })}</StatusChip>
                : <StatusChip tone="warning">{t.sv.waiting}</StatusChip>}
              {p.status === "confirmed" && <Link href={`/print/service-order/${o.id}?doc=receipt&payment=${p.id}`} className="text-sm font-medium text-navy-700 underline" data-testid="print-receipt">{t.pt.printReceipt}</Link>}
              {p.status === "recorded" && canConfirm && (
                <Button variant="ghost" loading={busy} onClick={() => confirm(p.id, p.version)} data-testid="confirm-payment">{t.sv.confirm}</Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {o.priceChanges.length > 0 && (
        <ul className="mt-2 text-xs text-slate-600">
          {o.priceChanges.map((c, i) => <li key={i}>{fmt(t.sv.priceChanged, { from: money(c.from, c.currency), to: money(c.to, c.currency), name: c.byName ?? "—" })} · <bdi>{c.reason}</bdi></li>)}
        </ul>
      )}
      {o.status !== "cancelled" && <OrderDocuments orderId={o.id} candidateId={o.candidateId} service={o.service.name} canEdit={canEdit} />}
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}

      {canEdit && o.status !== "cancelled" && (
        <div className="mt-3 flex flex-wrap gap-2">
          {o.priceSet && !o.paidInFull && !paying && cash.length > 0 && <Button variant="secondary" onClick={() => { setM(emptyMoney(cash)); setErrors({}); setPaying(true); }}>{t.sv.addPayment}</Button>}
          {o.status === "draft" && !o.priceSet && <Button variant="ghost" loading={busy} onClick={() => act("refresh_price")}>{t.sv.refreshPrice}</Button>}
          {o.status === "draft" && o.priceSet && <Button variant="ghost" loading={busy} onClick={() => act("submit")}>{t.sv.submit}</Button>}
          {isOwner && o.priceSet && !fixing && <Button variant="ghost" onClick={() => { setFixing(true); setFix({ amount: o.agreedPrice ?? "", reason: "" }); }}>{t.sv.correctPrice}</Button>}
          {(isOwner || live.length === 0) && <Button variant="ghost" loading={busy} onClick={() => act("cancel")}>{t.sv.cancel}</Button>}
        </div>
      )}
      {paying && (
        <form className="mt-3 grid gap-3 sm:grid-cols-3" onSubmit={pay} noValidate>
          <MoneyFields value={m} onChange={setM} cash={cash} errors={errors} idPrefix={`${uid}-p`} />
          <div className="flex items-end gap-2">
            <Button type="submit" loading={busy} disabled={!m.amount.trim()}>{t.sv.savePayment}</Button>
            <Button variant="ghost" onClick={() => setPaying(false)}>{t.common.cancel}</Button>
          </div>
        </form>
      )}
      {fixing && (
        <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={setPrice}>
          <Field label={t.sv.newPrice} htmlFor={`${uid}-np`}><Input id={`${uid}-np`} dir="ltr" inputMode="decimal" value={fix.amount} onChange={(e) => setFix({ ...fix, amount: e.target.value })} /></Field>
          <Field label={t.sv.reason} htmlFor={`${uid}-nr`}><Input id={`${uid}-nr`} value={fix.reason} onChange={(e) => setFix({ ...fix, reason: e.target.value })} maxLength={500} /></Field>
          <Button type="submit" loading={busy} disabled={fix.reason.trim().length < 3}>{t.common.save}</Button>
          <Button variant="ghost" onClick={() => setFixing(false)}>{t.common.cancel}</Button>
        </form>
      )}
    </li>
  );
}

/**
 * Services a candidate asked for (Mohamed's §15). Staff choose the country and service; the price is the owner's and
 * is locked on the request. "First Advance Received" is only the money actually received: it waits for someone else's
 * confirmation and is shown apart until then. Remaining = agreed price − confirmed payments.
 */
export function ServiceOrdersPanel({ candidateId, legalEntityId, destinationCountry, canEdit }: {
  candidateId: string; legalEntityId: string; destinationCountry: string | null; canEdit: boolean;
}) {
  const { t } = useI18n();
  const { state, can } = useAuth();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const uid = useId();
  const [orders, setOrders] = useState<ServiceOrder[] | null>(null);
  const [services, setServices] = useState<Service[]>([]);
  const [cash, setCash] = useState<CashAccount[]>([]);
  const [open, setOpen] = useState(false);
  const [country, setCountry] = useState(destinationCountry ?? "");
  const [serviceId, setServiceId] = useState("");
  const [payer, setPayer] = useState<"candidate" | "agency">("candidate");
  const [m, setM] = useState<MoneyForm>(emptyMoney([]));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [ok, setOk] = useState<string | null>(null);
  // One key per form opening: a double click sends the same request twice and gets one request and one payment.
  const [key, setKey] = useState(newKey());

  const load = useCallback(async () => {
    try { setOrders((await api<{ items: ServiceOrder[] }>(`/api/v1/candidates/${candidateId}/service-orders`)).items); }
    catch (e) { setError(errorMessage(t, e)); setOrders([]); }
  }, [candidateId, t]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!canEdit) return;
    Promise.all([
      api<{ items: Service[] }>(`/api/v1/services?legalEntityId=${legalEntityId}`),
      api<{ items: CashAccount[] }>(`/api/v1/finance/cash-accounts?legalEntityId=${legalEntityId}`).catch(() => ({ items: [] as CashAccount[] })),
    ]).then(([s, c]) => { setServices(s.items); setCash(c.items); setM(emptyMoney(c.items)); }).catch(() => setServices([]));
  }, [canEdit, legalEntityId]);

  const countries = useMemo(() => [...new Set(services.map((s) => s.country))].sort(), [services]);
  const inCountry = services.filter((s) => s.country === country);
  const chosen = services.find((s) => s.id === serviceId) ?? null;

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setErrors({}); setOk(null);
    try {
      const body: Record<string, unknown> = { serviceId, payer, submit: Boolean(chosen?.price) };
      if (chosen?.price && m.amount.trim() && Number(m.amount) > 0) body["advance"] = moneyBody(m);
      const o = await api<ServiceOrder>(`/api/v1/candidates/${candidateId}/service-orders`, { method: "POST", body, idempotencyKey: key });
      setOrders((x) => [o, ...(x ?? []).filter((y) => y.id !== o.id)]);
      setOpen(false); setServiceId(""); setM(emptyMoney(cash)); setKey(newKey());
      setOk(o.priceSet ? t.sv.createdOk : t.sv.createdDraft);
    } catch (err) { setError(errorMessage(t, err)); setErrors(fieldErrors(err)); } finally { setBusy(false); }
  }

  if (orders === null) return null;
  if (!canEdit && orders.length === 0) return null;
  return (
    <Card className="p-4 sm:p-6" data-testid="service-orders">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-navy-900">{t.sv.panelTitle}</h2>
        {canEdit && !open && <Button variant="secondary" onClick={() => { setOpen(true); setKey(newKey()); }}>{t.sv.addService}</Button>}
      </div>
      {ok && <div className="mt-3" aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {error && <div className="mt-3"><Alert tone="danger">{error}</Alert></div>}
      {open && (
        <form className="mt-4 grid gap-4 sm:grid-cols-3" onSubmit={create} noValidate>
          <Field label={t.sv.country} htmlFor={`${uid}-co`}>
            <Select id={`${uid}-co`} value={country} onChange={(e) => { setCountry(e.target.value); setServiceId(""); }}>
              <option value="">{t.common.none}</option>
              {countries.map((c) => <option key={c} value={c}>{flagEmoji(c)} {t.person.countries[c] ?? c}</option>)}
            </Select>
          </Field>
          <Field label={t.sv.service} htmlFor={`${uid}-s`} error={errors["serviceId"]}>
            <Select id={`${uid}-s`} value={serviceId} onChange={(e) => setServiceId(e.target.value)} disabled={!country}>
              <option value="">{t.common.none}</option>
              {inCountry.map((s) => <option key={s.id} value={s.id}>{s.name} ({t.sv.kinds[s.kind]})</option>)}
            </Select>
          </Field>
          <Field label={t.sv.payer} htmlFor={`${uid}-py`}>
            <Select id={`${uid}-py`} value={payer} onChange={(e) => setPayer(e.target.value as "candidate" | "agency")}>
              <option value="candidate">{t.sv.payerCandidate}</option><option value="agency">{t.sv.payerAgency}</option>
            </Select>
          </Field>
          {chosen && (
            <div className="sm:col-span-3" data-testid="locked-price">
              {chosen.price ? (
                <p className="text-sm text-slate-800">
                  {t.sv.lockedPrice} <span dir="ltr" className="font-semibold text-navy-900">{money(payer === "agency" ? (chosen.price.agencyPrice ?? chosen.price.candidatePrice) : chosen.price.candidatePrice, chosen.price.currency)}</span>
                  {chosen.price.requiredAdvance ? <> · {fmt(t.sv.requiredAdvance, { amount: money(chosen.price.requiredAdvance, chosen.price.currency) })}</> : null}
                  <span className="block text-xs text-slate-600">{t.sv.lockedNote}</span>
                </p>
              ) : <Alert tone="warning">{t.sv.priceNotSetBody}</Alert>}
            </div>
          )}
          {chosen?.price && cash.length > 0 && (
            <fieldset className="grid gap-3 sm:col-span-3 sm:grid-cols-3">
              <legend className="mb-1 text-sm font-semibold text-navy-900">{t.sv.firstAdvance}</legend>
              <MoneyFields value={m} onChange={setM} cash={cash} errors={errors} idPrefix={`${uid}-adv`} />
              <p className="text-xs text-slate-600 sm:col-span-3">{t.sv.firstAdvanceNote}</p>
            </fieldset>
          )}
          {chosen?.price && cash.length === 0 && <p className="text-sm text-slate-600 sm:col-span-3">{t.sv.noCashBox}</p>}
          <div className="flex gap-2 sm:col-span-3">
            <Button type="submit" loading={busy} disabled={!serviceId}>{chosen && !chosen.price ? t.sv.saveDraft : t.sv.save}</Button>
            <Button variant="ghost" onClick={() => setOpen(false)}>{t.common.cancel}</Button>
          </div>
        </form>
      )}
      {orders.length === 0 ? <p className="mt-3 text-sm text-slate-600">{t.sv.none}</p> : (
        <ul className="divide-y divide-slate-100">
          {orders.map((o) => <OrderCard key={o.id} order={o} cash={cash} canEdit={canEdit} canConfirm={isOwner || can("ledger:post")} isOwner={isOwner}
            onChanged={(n) => { setOrders((all) => (all ?? []).map((x) => (x.id === n.id ? n : x))); setOk(null); }} />)}
        </ul>
      )}
    </Card>
  );
}
