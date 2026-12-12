"use client";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { Alert, Button, Card, EmptyState, Field, Input, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { patch } from "@/lib/patch";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { money } from "@/lib/prices";
import { thisMonth } from "@/lib/spending";
import type { Commission, CommissionStatus, OrderOption, Rule } from "@/lib/payroll";
import { DateInput } from "@/components/date-input";

type Opt = { id: string; name: string };
const TONE: Record<CommissionStatus, "warning" | "info" | "success" | "neutral"> = { pending: "warning", approved: "info", paid: "success", cancelled: "neutral" };

// Commissions. Everyone on staff sees their own; the owner and salary:view see all. Only the owner adds, approves, pays or cancels
// (the database enforces it). One live commission per request and person: adding a second is refused.
export function CommissionsTab({ entityId, isOwner }: { entityId: string; isOwner: boolean }) {
  const { t } = useI18n();
  const uid = useId();
  const [items, setItems] = useState<Commission[] | null>(null);
  const [filter, setFilter] = useState<"all" | CommissionStatus>("all");
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [open, setOpen] = useState<{ id: string; kind: "approve" | "cancel" } | null>(null);
  const [month, setMonth] = useState(thisMonth());
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  // add form
  const [q, setQ] = useState("");
  const [orders, setOrders] = useState<OrderOption[]>([]);
  const [rules, setRules] = useState<Rule[]>([]);
  const [staff, setStaff] = useState<Opt[]>([]);
  const [add, setAdd] = useState({ orderId: "", ruleId: "", userId: "", costAmount: "" });
  const [errors, setErrors] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try { setItems((await api<{ items: Commission[] }>(`/api/v1/finance/commissions?legalEntityId=${entityId}${filter === "all" ? "" : `&status=${filter}`}`)).items); }
    catch (e) { setError(errorMessage(t, e)); setItems([]); }
  }, [entityId, filter, t]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!isOwner) return;
    api<{ items: Rule[] }>(`/api/v1/finance/commission-rules?legalEntityId=${entityId}`).then((r) => setRules(r.items.filter((x) => !x.retired))).catch(() => setRules([]));
    api<{ staff: Opt[] }>(`/api/v1/salaries?legalEntityId=${entityId}&month=${thisMonth()}`).then((r) => setStaff(r.staff)).catch(() => setStaff([]));
  }, [entityId, isOwner]);
  useEffect(() => {
    if (!isOwner) return;
    const id = setTimeout(() => {
      api<{ items: OrderOption[] }>(`/api/v1/finance/commission-orders?legalEntityId=${entityId}${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ""}`)
        .then((r) => setOrders(r.items)).catch(() => setOrders([]));
    }, 250);
    return () => clearTimeout(id);
  }, [entityId, isOwner, q]);

  const chosenRule = rules.find((r) => r.id === add.ruleId);
  async function accrue(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null); setErrors({}); setOk(null);
    try {
      await api(`/api/v1/finance/commission-orders/${add.orderId}/commissions`, { method: "POST", body: {
        ruleId: add.ruleId, ...(add.userId ? { userId: add.userId } : {}), ...(chosenRule?.basis === "margin" && add.costAmount.trim() ? { costAmount: add.costAmount.trim() } : {}),
      } });
      setOk(t.pay.coAccrued); setAdd({ orderId: "", ruleId: "", userId: "", costAmount: "" }); await load();
    } catch (err) { setError(errorMessage(t, err)); setErrors(fieldErrors(err)); } finally { setBusy(false); }
  }
  async function act(c: Commission, action: "approve" | "pay" | "cancel") {
    setBusy(true); setError(null); setOk(null);
    try {
      await api(`/api/v1/finance/commissions/${c.id}/action`, { method: "POST", body: {
        version: c.version, action, ...(action === "approve" ? { payrollMonth: month } : {}), ...(action === "cancel" ? { reason: reason.trim() } : {}),
      } });
      setOk(t.pay.coChanged); setOpen(null); setReason(""); await load();
    } catch (err) { setError(errorMessage(t, err)); await load(); } finally { setBusy(false); }
  }

  const basisText = (c: Commission) => (c.method === "percent"
    ? `${c.percent}% ${t.pay.ruleOf} ${money(c.basisAmount, c.currency)}${c.costAmount ? ` (${t.pay.coCost}: ${money(c.costAmount, c.currency)})` : ""}`
    : t.pay.ruleFlat);

  return (
    <div className="space-y-4">
      {error && <Alert tone="danger">{error}</Alert>}
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {isOwner && (
        <Card className="p-4 sm:p-6">
          <h2 className="text-base font-semibold text-navy-900">{t.pay.coNew}</h2>
          <form className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4" onSubmit={accrue} noValidate aria-label={t.pay.coNew}>
            <Field label={t.pay.coSearch} htmlFor={`${uid}-q`}><Input id={`${uid}-q`} value={q} onChange={(e) => setQ(e.target.value)} /></Field>
            <Field label={t.pay.coRequest} htmlFor={`${uid}-o`} error={errors["orderId"]}>
              <Select id={`${uid}-o`} value={add.orderId} onChange={(e) => setAdd(patch({ orderId: e.target.value }))}>
                <option value="">{t.pay.select}</option>
                {orders.map((o) => <option key={o.id} value={o.id}>{o.number} · {o.fileNo} · {o.serviceName} · {money(o.price, o.currency)}{o.liveCommissions > 0 ? ` · ${t.pay.coHasLive}` : ""}</option>)}
              </Select>
              {orders.length === 0 && <span className="mt-1 block text-xs text-slate-600">{t.pay.coNoOrders}</span>}
            </Field>
            <Field label={t.pay.coRule} htmlFor={`${uid}-r`} error={errors["ruleId"]}>
              <Select id={`${uid}-r`} value={add.ruleId} onChange={(e) => setAdd(patch({ ruleId: e.target.value }))}>
                <option value="">{t.pay.select}</option>{rules.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </Select>
            </Field>
            <Field label={t.pay.coEarnedBy} htmlFor={`${uid}-u`}>
              <Select id={`${uid}-u`} value={add.userId} onChange={(e) => setAdd(patch({ userId: e.target.value }))}>
                <option value="">{t.pay.coDefaultPerson}</option>{staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </Select>
            </Field>
            {chosenRule?.basis === "margin" && (
              <Field label={t.pay.coCost} htmlFor={`${uid}-c`} error={errors["costAmount"]}><Input id={`${uid}-c`} dir="ltr" inputMode="decimal" value={add.costAmount} onChange={(e) => setAdd(patch({ costAmount: e.target.value }))} /></Field>
            )}
            <div className="flex items-end"><Button type="submit" loading={busy} disabled={!add.orderId || !add.ruleId}>{t.pay.coAccrue}</Button></div>
          </form>
        </Card>
      )}

      <Card>
        <div className="flex flex-wrap items-end gap-3 border-b border-slate-100 p-4">
          <Field label={t.pay.status} htmlFor={`${uid}-f`}>
            <Select id={`${uid}-f`} value={filter} onChange={(e) => setFilter(e.target.value as "all" | CommissionStatus)}>
              <option value="all">{t.pay.coAll}</option>
              {(["pending", "approved", "paid", "cancelled"] as const).map((s) => <option key={s} value={s}>{t.pay.coStatus[s]}</option>)}
            </Select>
          </Field>
        </div>
        {items === null ? <div className="space-y-3 p-4" role="status" aria-label={t.common.loading}>{[0, 1].map((i) => <Skeleton key={i} className="h-10" />)}</div>
          : items.length === 0 ? <EmptyState title={t.pay.coNone} body={t.pay.coNoneBody} />
          : (
            <ul className="divide-y divide-slate-100" data-testid="commission-list">
              {items.map((c) => (
                <li key={c.id} className="space-y-2 p-4" data-testid="commission-row">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-medium text-navy-900">
                        <bdi>{c.user.name}</bdi> · <span dir="ltr">{c.orderNumber}</span> · <span dir="ltr" data-testid="commission-amount">{money(c.amount, c.currency)}</span>{" "}
                        <StatusChip tone={TONE[c.status]}>{t.pay.coStatus[c.status]}</StatusChip>
                      </p>
                      <p className="text-sm text-slate-600"><bdi>{c.ruleName}</bdi> · {basisText(c)}{c.payrollMonth ? ` · ${t.pay.coMonth}: ${c.payrollMonth}` : ""}</p>
                      {c.cancelReason && <p className="text-sm text-slate-600">{t.pay.reason}: <bdi>{c.cancelReason}</bdi></p>}
                      {c.orderCancelled && c.status !== "cancelled" && <p className="mt-1"><StatusChip tone="danger">{t.pay.coOrderCancelled}</StatusChip></p>}
                    </div>
                    {isOwner && (c.status === "pending" || c.status === "approved") && (
                      <div className="flex flex-wrap gap-2">
                        {c.status === "pending" && <Button variant="secondary" onClick={() => setOpen({ id: c.id, kind: "approve" })}>{t.pay.coApprove}</Button>}
                        {c.status === "approved" && <Button variant="secondary" loading={busy} onClick={() => void act(c, "pay")}>{t.pay.coPay}</Button>}
                        <Button variant="ghost" onClick={() => { setOpen({ id: c.id, kind: "cancel" }); setReason(""); }}>{t.pay.coCancel}</Button>
                      </div>
                    )}
                  </div>
                  {open?.id === c.id && open.kind === "approve" && (
                    <div className="flex flex-wrap items-end gap-3 rounded-lg bg-slate-50 p-3">
                      <Field label={t.pay.coPayrollMonth} htmlFor={`${uid}-pm-${c.id}`}><DateInput id={`${uid}-pm-${c.id}`} mode="month" value={month} onChange={(e) => setMonth(e.target.value || thisMonth())} /></Field>
                      <Button loading={busy} onClick={() => void act(c, "approve")}>{t.pay.coConfirm}</Button>
                      <Button variant="ghost" onClick={() => setOpen(null)}>{t.pay.cancel}</Button>
                    </div>
                  )}
                  {open?.id === c.id && open.kind === "cancel" && (
                    <div className="flex flex-wrap items-end gap-3 rounded-lg bg-slate-50 p-3">
                      <Field label={t.pay.coCancelReason} htmlFor={`${uid}-cr-${c.id}`}><Input id={`${uid}-cr-${c.id}`} value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} /></Field>
                      <Button variant="danger" loading={busy} disabled={reason.trim().length < 3} onClick={() => void act(c, "cancel")}>{t.pay.coConfirm}</Button>
                      <Button variant="ghost" onClick={() => setOpen(null)}>{t.pay.cancel}</Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
      </Card>
    </div>
  );
}
