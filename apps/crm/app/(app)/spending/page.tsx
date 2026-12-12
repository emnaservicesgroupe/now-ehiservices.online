"use client";
import { patch } from "@/lib/patch";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { Alert, Button, Card, EmptyState, Field, Input, Select, Skeleton, StatusChip, type Tone } from "@globe-bridge/ui";
import { Plus } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { newKey } from "@/lib/applications";
import { day, money } from "@/lib/prices";
import type { LedgerAccount } from "@/lib/ledger";
import type { CashAccount } from "@/lib/services";
import { monthEnd, thisMonth, tiranaToday, type Expense, type ExpenseCategory, type ExpenseStatus } from "@/lib/spending";
import { DateInput } from "@/components/date-input";

const TONE: Record<ExpenseStatus, Tone> = { recorded: "attention", confirmed: "success", reversed: "done", discarded: "done" };
const emptyForm = () => ({ spendDate: tiranaToday(), categoryId: "", amount: "", currency: "EUR", cashAccountId: "", paidTo: "", description: "", reference: "" });

function Row({ x, meId, isOwner, canPost, canReverse, onChanged }: { x: Expense; meId: string; isOwner: boolean; canPost: boolean; canReverse: boolean; onChanged: (e: Expense) => void }) {
  const { t, locale } = useI18n();
  const uid = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reversing, setReversing] = useState(false);
  const [reason, setReason] = useState("");
  async function act(action: "confirm" | "discard" | "reverse") {
    setBusy(true); setError(null);
    try { onChanged(await api<Expense>(`/api/v1/spending/${x.id}/action`, { method: "POST", body: { version: x.version, action, ...(action === "reverse" ? { reason: reason.trim() } : {}) } })); setReversing(false); }
    catch (e) { setError(errorMessage(t, e)); } finally { setBusy(false); }
  }
  const mine = x.createdBy.id === meId;
  return (
    <li className="px-4 py-3" data-testid="expense" data-status={x.status}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium text-navy-900">{x.description}{x.paidTo && <span className="text-slate-600"> · <bdi>{x.paidTo}</bdi></span>}</p>
          <p className="text-xs text-slate-600">
            {day(x.spendDate, locale)} · {x.category}{x.staff && <> · <bdi>{x.staff.name}</bdi> ({x.salaryMonth})</>} · {x.cashBox}
            {x.number && <> · <span dir="ltr">{x.number}</span></>}
          </p>
          <p className="text-xs text-slate-500">{fmt(t.sp.recordedBy, { name: x.createdBy.name })}{x.confirmedBy && <> · {fmt(t.sp.confirmedBy, { name: x.confirmedBy.name })}</>}{x.reason && <> · {x.reason}</>}</p>
        </div>
        <div className="flex flex-col items-end gap-1">
          <p className="text-base font-semibold text-navy-900" dir="ltr" data-testid="expense-amount">{money(x.amount, x.currency)}</p>
          <StatusChip tone={TONE[x.status]}>{t.sp.status[x.status]}</StatusChip>
        </div>
      </div>
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      <div className="mt-2 flex flex-wrap gap-2">
        {x.status === "recorded" && canPost && (!mine || isOwner) && <Button size="sm" loading={busy} onClick={() => void act("confirm")}>{t.sp.confirm}</Button>}
        {x.status === "recorded" && (mine || isOwner || canPost) && <Button size="sm" variant="ghost" loading={busy} onClick={() => void act("discard")}>{t.sp.discard}</Button>}
        {x.status === "confirmed" && canReverse && !reversing && <Button size="sm" variant="ghost" onClick={() => setReversing(true)}>{t.sp.reverse}</Button>}
      </div>
      {reversing && (
        <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void act("reverse"); }}>
          <Field label={t.sp.reason} htmlFor={`${uid}-r`}><Input id={`${uid}-r`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} /></Field>
          <Button type="submit" size="sm" loading={busy} disabled={reason.trim().length < 3}>{t.sp.reverse}</Button>
          <Button size="sm" variant="ghost" onClick={() => setReversing(false)}>{t.common.cancel}</Button>
        </form>
      )}
    </li>
  );
}

function Categories({ entityId, categories, onChanged }: { entityId: string; categories: ExpenseCategory[]; onChanged: () => void }) {
  const { t } = useI18n();
  const uid = useId();
  const [accounts, setAccounts] = useState<LedgerAccount[]>([]);
  const [f, setF] = useState({ name: "", accountId: "", isSalary: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ items: LedgerAccount[] }>(`/api/v1/ledger/accounts?legalEntityId=${entityId}`)
      .then((r) => { const e = r.items.filter((a) => a.kind === "expense" && a.active); setAccounts(e); setF(patch({ accountId: e[0]?.id ?? "" })); })
      .catch(() => setAccounts([]));
  }, [entityId]);
  async function add(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try { await api("/api/v1/spending/categories", { method: "POST", body: { legalEntityId: entityId, name: f.name.trim(), accountId: f.accountId, isSalary: f.isSalary } }); setF(patch({ name: "", isSalary: false })); onChanged(); }
    catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }
  async function toggle(c: ExpenseCategory) {
    try { await api(`/api/v1/spending/categories/${c.id}`, { method: "PATCH", body: { name: c.name, accountId: c.accountId, active: !c.active } }); onChanged(); }
    catch (err) { setError(errorMessage(t, err)); }
  }
  return (
    <Card className="p-4 sm:p-6" data-testid="spend-categories">
      <h2 className="text-base font-semibold text-navy-900">{t.sp.categories}</h2>
      <p className="mt-1 text-sm text-slate-600">{t.sp.categoriesHint}</p>
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      <ul className="mt-3 divide-y divide-slate-100">
        {categories.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
            <span><span className="font-medium text-navy-900">{c.name}</span> <span className="text-slate-600">· {c.account}</span>{c.isSalary && <> · <StatusChip tone="info">{t.sp.salaryCat}</StatusChip></>}</span>
            <Button size="sm" variant="ghost" onClick={() => void toggle(c)}>{c.active ? t.sp.deactivate : t.sp.activate}</Button>
          </li>
        ))}
      </ul>
      {accounts.length === 0 ? <p className="mt-3 text-sm text-amber-800">{t.sp.noExpenseAccount}</p> : (
        <form className="mt-3 grid gap-3 sm:grid-cols-4" onSubmit={add} noValidate>
          <Field label={t.sp.catName} htmlFor={`${uid}-n`}><Input id={`${uid}-n`} value={f.name} maxLength={80} onChange={(e) => setF(patch({ name: e.target.value }))} /></Field>
          <Field label={t.sp.account} htmlFor={`${uid}-a`}><Select id={`${uid}-a`} value={f.accountId} onChange={(e) => setF(patch({ accountId: e.target.value }))}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</Select></Field>
          <label className="flex items-end gap-2 pb-3 text-sm text-slate-700"><input type="checkbox" checked={f.isSalary} onChange={(e) => setF(patch({ isSalary: e.target.checked }))} className="size-4" />{t.sp.isSalary}</label>
          <div className="flex items-end"><Button type="submit" loading={busy} disabled={f.name.trim().length < 2 || !f.accountId}>{t.sp.addCategory}</Button></div>
        </form>
      )}
    </Card>
  );
}

export default function SpendingPage() {
  const { t } = useI18n();
  const { state, can } = useAuth();
  const me = state.status === "authed" ? state.me : null;
  const isOwner = !!me?.isOwner;
  const canCreate = isOwner || can("ledger:create");
  const uid = useId();
  const [entityId, setEntityId] = useState("");
  const [month, setMonth] = useState(thisMonth());
  const [items, setItems] = useState<Expense[] | null>(null);
  const [categories, setCategories] = useState<ExpenseCategory[]>([]);
  const [cash, setCash] = useState<CashAccount[]>([]);
  const [staff, setStaff] = useState<{ id: string; name: string }[]>([]);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(emptyForm());
  const [salary, setSalary] = useState({ staffUserId: "", salaryMonth: thisMonth() });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState(newKey());

  useEffect(() => { api<{ items: { id: string }[] }>("/api/v1/reference/entities").then((r) => setEntityId(r.items[0]?.id ?? "")).catch((e) => setError(errorMessage(t, e))); }, [t]);
  const loadCats = useCallback(async () => {
    if (!entityId) return;
    setCategories((await api<{ items: ExpenseCategory[] }>(`/api/v1/spending/categories?legalEntityId=${entityId}`)).items);
  }, [entityId]);
  const load = useCallback(async () => {
    if (!entityId) return;
    try { setItems((await api<{ items: Expense[] }>(`/api/v1/spending?legalEntityId=${entityId}&from=${month}-01&to=${monthEnd(month)}`)).items); }
    catch (e) { setError(errorMessage(t, e)); setItems([]); }
  }, [entityId, month, t]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!entityId) return;
    void loadCats().catch(() => setCategories([]));
    api<{ items: CashAccount[] }>(`/api/v1/finance/cash-accounts?legalEntityId=${entityId}`).then((r) => { setCash(r.items); setForm(patch({ cashAccountId: r.items[0]?.id ?? "" })); }).catch(() => setCash([]));
    if (isOwner) api<{ staff: { id: string; name: string }[] }>(`/api/v1/salaries?legalEntityId=${entityId}&month=${thisMonth()}`).then((r) => setStaff(r.staff)).catch(() => setStaff([]));
  }, [entityId, isOwner, loadCats]);

  const usable = categories.filter((c) => c.active && (isOwner || !c.isSalary));
  const chosen = categories.find((c) => c.id === form.categoryId);
  useEffect(() => { if (!form.categoryId && usable[0]) setForm(patch({ categoryId: usable[0].id })); }, [usable, form.categoryId]);

  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null); setErrors({}); setOk(null);
    try {
      const body: Record<string, string> = { legalEntityId: entityId, categoryId: form.categoryId, amount: form.amount.trim(), currency: form.currency.trim(), spendDate: form.spendDate, cashAccountId: form.cashAccountId, description: form.description.trim() };
      if (form.paidTo.trim()) body["paidTo"] = form.paidTo.trim();
      if (form.reference.trim()) body["reference"] = form.reference.trim();
      if (chosen?.isSalary) { body["staffUserId"] = salary.staffUserId; body["salaryMonth"] = salary.salaryMonth; }
      await api<Expense>("/api/v1/spending", { method: "POST", body, idempotencyKey: key });
      setKey(newKey()); setForm((f) => ({ ...emptyForm(), categoryId: f.categoryId, cashAccountId: f.cashAccountId, currency: f.currency })); setOk(t.sp.saved); setOpen(false);
      await load();
    } catch (err) { setError(errorMessage(t, err)); setErrors(fieldErrors(err)); setKey(newKey()); } finally { setBusy(false); }
  }

  const totals = (items ?? []).filter((x) => x.status === "confirmed").reduce<Record<string, number>>((a, x) => ({ ...a, [x.currency]: Math.round(((a[x.currency] ?? 0) + Number(x.amount)) * 100) / 100 }), {});
  const waiting = (items ?? []).filter((x) => x.status === "recorded").length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold text-navy-900">{t.sp.title}</h1><p className="mt-1 max-w-3xl text-sm text-slate-600">{t.sp.subtitle}</p></div>
        {canCreate && <Button onClick={() => setOpen((o) => !o)} aria-expanded={open} disabled={!usable.length || !cash.length}><Plus className="size-4" aria-hidden />{t.sp.add}</Button>}
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {canCreate && entityId && (!usable.length || !cash.length) && <Alert tone="warning">{!cash.length ? t.sp.needCash : t.sp.needCategory}</Alert>}

      {open && (
        <Card className="p-4 sm:p-6">
          <form className="grid gap-3 sm:grid-cols-3" onSubmit={save} noValidate aria-label={t.sp.add}>
            <Field label={t.sp.date} htmlFor={`${uid}-d`} error={errors["spendDate"]}><DateInput id={`${uid}-d`} value={form.spendDate} onChange={(e) => setForm(patch({ spendDate: e.target.value }))} /></Field>
            <Field label={t.sp.category} htmlFor={`${uid}-c`}><Select id={`${uid}-c`} value={form.categoryId} onChange={(e) => setForm(patch({ categoryId: e.target.value }))}>{usable.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select></Field>
            <Field label={t.sp.cashBox} htmlFor={`${uid}-cb`}><Select id={`${uid}-cb`} value={form.cashAccountId} onChange={(e) => setForm(patch({ cashAccountId: e.target.value }))}>{cash.map((c) => <option key={c.id} value={c.id}>{c.code} {c.name}</option>)}</Select></Field>
            <Field label={t.sp.amount} htmlFor={`${uid}-a`} error={errors["amount"]}><Input id={`${uid}-a`} dir="ltr" inputMode="decimal" value={form.amount} onChange={(e) => setForm(patch({ amount: e.target.value }))} /></Field>
            <Field label={t.sp.currency} htmlFor={`${uid}-cur`} error={errors["currency"]}><Input id={`${uid}-cur`} dir="ltr" maxLength={3} value={form.currency} onChange={(e) => setForm(patch({ currency: e.target.value }))} /></Field>
            <Field label={t.sp.paidTo} htmlFor={`${uid}-p`}><Input id={`${uid}-p`} value={form.paidTo} maxLength={160} onChange={(e) => setForm(patch({ paidTo: e.target.value }))} /></Field>
            <div className="sm:col-span-2"><Field label={t.sp.description} htmlFor={`${uid}-desc`} error={errors["description"]}><Input id={`${uid}-desc`} value={form.description} maxLength={500} onChange={(e) => setForm(patch({ description: e.target.value }))} /></Field></div>
            <Field label={t.sp.reference} htmlFor={`${uid}-ref`}><Input id={`${uid}-ref`} value={form.reference} maxLength={120} onChange={(e) => setForm(patch({ reference: e.target.value }))} /></Field>
            {chosen?.isSalary && (
              <>
                <Field label={t.sp.staff} htmlFor={`${uid}-s`}><Select id={`${uid}-s`} value={salary.staffUserId} onChange={(e) => setSalary(patch({ staffUserId: e.target.value }))}><option value="">—</option>{staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
                <Field label={t.sp.salaryMonth} htmlFor={`${uid}-m`}><DateInput id={`${uid}-m`} mode="month" value={salary.salaryMonth} onChange={(e) => setSalary(patch({ salaryMonth: e.target.value }))} /></Field>
              </>
            )}
            <p className="text-xs text-slate-600 sm:col-span-3">{t.sp.confirmNote}</p>
            <div className="flex justify-end sm:col-span-3">
              <Button type="submit" loading={busy} disabled={!form.amount.trim() || form.description.trim().length < 2 || !form.categoryId || !form.cashAccountId || (!!chosen?.isSalary && !salary.staffUserId)}>{t.sp.save}</Button>
            </div>
          </form>
        </Card>
      )}

      <Card>
        <div className="flex flex-wrap items-end justify-between gap-3 border-b border-slate-100 p-4">
          <Field label={t.sp.month} htmlFor={`${uid}-mo`}><DateInput id={`${uid}-mo`} mode="month" value={month} onChange={(e) => setMonth(e.target.value || thisMonth())} /></Field>
          <div className="text-end text-sm" data-testid="spend-totals">
            <p className="text-slate-600">{t.sp.confirmedTotal}</p>
            <p className="font-semibold text-navy-900" dir="ltr">{Object.keys(totals).length ? Object.entries(totals).map(([c, v]) => money(v.toFixed(2), c)).join(" · ") : "0"}</p>
            {waiting > 0 && <p className="text-xs text-amber-800">{fmt(t.sp.waiting, { n: String(waiting) })}</p>}
          </div>
        </div>
        {items === null ? <div className="space-y-3 p-4" role="status" aria-label={t.common.loading}>{[0, 1, 2].map((i) => <Skeleton key={i} className="h-10" />)}</div>
          : items.length === 0 ? <EmptyState title={t.sp.none} body={t.sp.noneBody} />
          : <ul className="divide-y divide-slate-100">{items.map((x) => <Row key={x.id} x={x} meId={me?.id ?? ""} isOwner={isOwner} canPost={isOwner || can("ledger:post")} canReverse={isOwner || can("ledger:reverse")}
              onChanged={(n) => setItems((all) => (all ?? []).map((y) => (y.id === n.id ? n : y)))} />)}</ul>}
      </Card>

      {isOwner && entityId && <Categories entityId={entityId} categories={categories} onChanged={() => void loadCats()} />}
    </div>
  );
}
