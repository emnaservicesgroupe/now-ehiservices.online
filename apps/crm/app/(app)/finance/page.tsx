"use client";
import Link from "next/link";
import { useCallback, useEffect, useId, useMemo, useState, type FormEvent } from "react";
import { Alert, Button, Card, EmptyState, Field, Input, Select, Skeleton, StatusChip, type Tone } from "@globe-bridge/ui";
import { Plus, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage } from "@/lib/errors";
import { newKey, type Employer } from "@/lib/applications";
import type { Agency } from "@/lib/agencies";
import { day, money } from "@/lib/prices";
import { cents, fromCents, type LedgerAccount } from "@/lib/ledger";
import { DateInput } from "@/components/date-input";
import {
  settles, sideOf, type DocKind, type DocStatus, type FinanceDocument, type FinanceSettings, type Party, type PartyKind, type Payment,
  type PaymentStatus, type Supplier,
} from "@/lib/finance";

type Entity = { id: string; name: string };
type Pick = { kind: PartyKind; id: string; name: string };
type LineForm = { accountId: string; description: string; amount: string };
const today = () => new Date().toISOString().slice(0, 10);
const DOC_TONE: Record<DocStatus, Tone> = { draft: "neutral", submitted: "attention", approved: "info", posted: "success", voided: "done", discarded: "done" };
const PAY_TONE: Record<PaymentStatus, Tone> = { recorded: "attention", confirmed: "success", reversed: "done", discarded: "done" };
const blankLine = (): LineForm => ({ accountId: "", description: "", amount: "" });
const post = (url: string, body: object) => api(url, { method: "POST", body, idempotencyKey: newKey() });

function useRun(onChanged: () => void) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await fn(); onChanged(); return true; } catch (e) { setError(errorMessage(t, e)); return false; } finally { setBusy(false); }
  };
  return { busy, error, run };
}

function partyLabel(t: ReturnType<typeof useI18n>["t"], p: Party | Pick) {
  return `${p.name ?? t.common.none} (${t.fi.partyKinds[p.kind]})`;
}

function AllocationList({ items, onChanged, show }: { items: FinanceDocument["allocations"]; onChanged: () => void; show: "payment" | "document" }) {
  const { t, locale } = useI18n();
  const { can } = useAuth();
  const uid = useId();
  const [undo, setUndo] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const { busy, error, run } = useRun(onChanged);
  if (!items?.length) return null;
  return (
    <div>
      <h3 className="text-sm font-semibold text-navy-900">{t.fi.allocations}</h3>
      {error && <Alert tone="danger">{error}</Alert>}
      <ul className="text-sm text-slate-800">
        {items.map((a) => (
          <li key={a.id} className="py-1" data-testid="fin-allocation" data-status={a.status}>
            <div className="flex min-h-11 flex-wrap items-center justify-between gap-2">
              <span>
                <span dir="ltr">{show === "payment" ? (a.paymentNumber ?? "—") : (a.documentNumber ?? "—")}</span> · <span dir="ltr">{money(a.amount, a.currency)}</span>
                {" · "}{day(a.createdAt.slice(0, 10), locale)}{a.status === "reversed" ? ` · ${t.fi.allocationReversed}${a.reason ? `: ${a.reason}` : ""}` : ""}
              </span>
              {a.status === "active" && can("ledger:reverse") && undo !== a.id && <Button variant="ghost" onClick={() => setUndo(a.id)}>{t.fi.undoAllocation}</Button>}
            </div>
            {undo === a.id && (
              <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void run(() => post(`/api/v1/finance/allocations/${a.id}/reverse`, { reason: reason.trim() })).then((ok) => { if (ok) { setUndo(null); setReason(""); } }); }}>
                <Field label={t.fi.undoReason} htmlFor={`${uid}-${a.id}`}><Input id={`${uid}-${a.id}`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} /></Field>
                <Button type="submit" loading={busy} disabled={reason.trim().length < 3}>{t.fi.undoAllocation}</Button>
                <Button variant="ghost" onClick={() => setUndo(null)}>{t.common.cancel}</Button>
              </form>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** One invoice, credit note or bill: its lines, settlements and the next steps the user may take. */
function DocRow({ doc, onChanged, onCredit }: { doc: FinanceDocument; onChanged: () => void; onCredit: (d: FinanceDocument) => void }) {
  const { t, locale } = useI18n();
  const { can, state } = useAuth();
  const uid = useId();
  const me = state.status === "authed" ? state.me : null;
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState<FinanceDocument | null>(null);
  const [ask, setAsk] = useState<null | "return" | "void">(null);
  const [reason, setReason] = useState("");
  const changed = () => { setFull(null); setAsk(null); setReason(""); onChanged(); };
  const { busy, error, run } = useRun(changed);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  useEffect(() => {
    if (!open || full) return;
    api<FinanceDocument>(`/api/v1/finance/documents/${doc.id}`).then(setFull).catch((e) => setLoadErr(errorMessage(t, e)));
  }, [open, full, doc.id, t]);
  const act = (action: string) => run(() => post(`/api/v1/finance/documents/${doc.id}/action`, { version: doc.version, action, ...(reason.trim() ? { reason: reason.trim() } : {}) }));
  const own = doc.createdByName === me?.displayName;
  const open$ = cents(doc.openAmount);
  return (
    <li className="py-3" data-testid="fin-doc" data-status={doc.status} data-kind={doc.kind}>
      <button type="button" className="flex w-full min-h-11 flex-wrap items-start justify-between gap-3 text-start" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="min-w-0">
          <span className="block font-semibold text-navy-900">{t.fi.kinds[doc.kind]} <span dir="ltr">{doc.number ?? ""}</span> · <bdi>{doc.party.name ?? "—"}</bdi></span>
          <span className="block text-sm text-slate-700"><bdi>{doc.memo}</bdi> · {day(doc.docDate, locale)}{doc.dueDate ? ` · ${fmt(t.fi.due, { date: day(doc.dueDate, locale) })}` : ""}</span>
        </span>
        <span className="flex flex-col items-end gap-1">
          <span className="font-semibold text-navy-900" dir="ltr">{money(doc.total, doc.currency)}</span>
          <span className="flex flex-wrap justify-end gap-2">
            <StatusChip tone={DOC_TONE[doc.status]}>{t.fi.docStatus[doc.status]}</StatusChip>
            {doc.status === "posted" && !doc.creditFor && (open$ > 0
              ? <StatusChip tone="warning">{fmt(t.fi.openAmount, { amount: money(doc.openAmount, doc.currency) })}</StatusChip>
              : <StatusChip tone="done">{t.fi.settled}</StatusChip>)}
          </span>
        </span>
      </button>
      {open && (
        <div className="mt-2 space-y-3">
          {loadErr && <Alert tone="danger">{loadErr}</Alert>}
          <Link href={`/print/invoice/${doc.id}`} className="inline-block text-sm font-medium text-navy-700 underline" data-testid="print-doc">{t.pt.printDoc}</Link>
          {!full ? <Skeleton className="h-16" /> : (
            <>
              <table className="w-full text-sm">
                <thead><tr className="text-slate-600"><th className="py-1 text-start font-medium">{t.fi.description}</th><th className="py-1 text-start font-medium">{t.lg.account}</th><th className="py-1 text-end font-medium">{t.lg.amount}</th></tr></thead>
                <tbody>
                  {full.lines?.map((l) => (
                    <tr key={l.id} className="border-t border-slate-100">
                      <td className="py-1"><bdi>{l.description}</bdi></td>
                      <td className="py-1"><span dir="ltr">{l.account.code}</span> <bdi>{l.account.name}</bdi></td>
                      <td className="py-1 text-end" dir="ltr">{money(l.amount, doc.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {full.creditFor && <p className="text-sm text-slate-700">{fmt(t.fi.corrects, { number: full.creditFor.number ?? "—" })}</p>}
              {full.externalRef && <p className="text-sm text-slate-700">{fmt(t.fi.theirRef, { ref: full.externalRef })}</p>}
              {!!full.credits?.length && (
                <p className="text-sm text-slate-700">{t.fi.creditsIssued}: {full.credits.map((c) => `${c.number ?? t.lg.noNumber} (${money(c.total, doc.currency)}, ${t.fi.docStatus[c.status]})`).join(" · ")}</p>
              )}
              <AllocationList items={full.allocations} onChanged={changed} show="payment" />
            </>
          )}
          {doc.reason && <p className="text-sm text-slate-700">{fmt(t.lg.reasonWas, { reason: doc.reason })}</p>}
          {doc.approvedByName && <p className="text-xs text-slate-600">{fmt(t.lg.approvedBy, { name: doc.approvedByName })}{doc.postedByName ? ` · ${fmt(t.lg.postedBy, { name: doc.postedByName })}` : ""}</p>}
          {error && <Alert tone="danger">{error}</Alert>}
          {!ask && (
            <div className="flex flex-wrap gap-2">
              {doc.status === "draft" && can("ledger:create") && <Button loading={busy} onClick={() => void act("submit")}>{t.lg.submit}</Button>}
              {doc.status === "submitted" && can("ledger:approve") && (me?.isOwner || !own) && <Button loading={busy} onClick={() => void act("approve")}>{t.lg.approve}</Button>}
              {doc.status === "approved" && can("ledger:post") && <Button loading={busy} onClick={() => void act("post")}>{t.lg.post}</Button>}
              {(doc.status === "submitted" || doc.status === "approved") && can("ledger:approve") && <Button variant="ghost" onClick={() => setAsk("return")}>{t.lg.return}</Button>}
              {doc.status === "draft" && can("ledger:create") && <Button variant="ghost" loading={busy} onClick={() => void act("discard")}>{t.lg.discard}</Button>}
              {doc.status === "posted" && (doc.kind === "sales_invoice" || doc.kind === "supplier_bill") && open$ > 0 && can("ledger:create") &&
                <Button variant="ghost" onClick={() => onCredit(doc)}>{doc.kind === "sales_invoice" ? t.fi.issueCredit : t.fi.recordSupplierCredit}</Button>}
              {doc.status === "posted" && can("ledger:reverse") && <Button variant="ghost" onClick={() => setAsk("void")}>{t.fi.void}</Button>}
            </div>
          )}
          {doc.status === "submitted" && own && !me?.isOwner && <p className="text-xs text-slate-600">{t.lg.otherApproves}</p>}
          {ask && (
            <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void act(ask); }}>
              <Field label={ask === "void" ? t.fi.voidReason : t.lg.returnReason} htmlFor={`${uid}-r`}>
                <Input id={`${uid}-r`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} required />
              </Field>
              <Button type="submit" loading={busy} disabled={reason.trim().length < 3}>{ask === "void" ? t.fi.void : t.lg.return}</Button>
              <Button variant="ghost" onClick={() => setAsk(null)}>{t.common.cancel}</Button>
            </form>
          )}
          {ask === "void" && <p className="text-xs text-slate-600">{t.fi.voidNote}</p>}
        </div>
      )}
    </li>
  );
}

/** One payment: confirm it, then allocate it to the partner's open documents. */
function PaymentRow({ payment, openDocs, onChanged }: { payment: Payment; openDocs: FinanceDocument[]; onChanged: () => void }) {
  const { t, locale } = useI18n();
  const { can, state } = useAuth();
  const uid = useId();
  const me = state.status === "authed" ? state.me : null;
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState<Payment | null>(null);
  const [ask, setAsk] = useState(false);
  const [reason, setReason] = useState("");
  const [alloc, setAlloc] = useState({ documentId: "", amount: "" });
  const changed = () => { setFull(null); setAsk(false); setReason(""); setAlloc({ documentId: "", amount: "" }); onChanged(); };
  const { busy, error, run } = useRun(changed);
  useEffect(() => {
    if (!open || full) return;
    api<Payment>(`/api/v1/finance/payments/${payment.id}`).then(setFull).catch(() => setFull(null));
  }, [open, full, payment.id]);
  const act = (action: string) => run(() => post(`/api/v1/finance/payments/${payment.id}/action`, { version: payment.version, action, ...(reason.trim() ? { reason: reason.trim() } : {}) }));
  const candidates = openDocs.filter((d) => d.party.kind === payment.party.kind && d.party.id === payment.party.id && d.currency === payment.currency && settles(payment, d) && cents(d.openAmount) > 0);
  const free = cents(payment.unallocated);
  const pick = (id: string) => {
    const d = candidates.find((x) => x.id === id);
    setAlloc({ documentId: id, amount: d ? fromCents(Math.min(free, cents(d.openAmount))) : "" });
  };
  const own = payment.createdByName === me?.displayName;
  return (
    <li className="py-3" data-testid="fin-payment" data-status={payment.status}>
      <button type="button" className="flex w-full min-h-11 flex-wrap items-start justify-between gap-3 text-start" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="min-w-0">
          <span className="block font-semibold text-navy-900">{t.fi.directions[`${payment.direction}_${payment.side}`]} <span dir="ltr">{payment.number ?? ""}</span> · <bdi>{payment.party.name ?? "—"}</bdi></span>
          <span className="block text-sm text-slate-700">{day(payment.payDate, locale)}{payment.reference ? <> · <bdi>{payment.reference}</bdi></> : null}{payment.cashAccount.name ? <> · <bdi>{payment.cashAccount.name}</bdi></> : null}</span>
        </span>
        <span className="flex flex-col items-end gap-1">
          <span className="font-semibold text-navy-900" dir="ltr">{money(payment.amount, payment.currency)}</span>
          <span className="flex flex-wrap justify-end gap-2">
            <StatusChip tone={PAY_TONE[payment.status]}>{t.fi.payStatus[payment.status]}</StatusChip>
            {payment.status === "confirmed" && free > 0 && <StatusChip tone="warning">{fmt(t.fi.unallocated, { amount: money(payment.unallocated, payment.currency) })}</StatusChip>}
          </span>
        </span>
      </button>
      {open && (
        <div className="mt-2 space-y-3">
          {full ? <AllocationList items={full.allocations} onChanged={changed} show="document" /> : <Skeleton className="h-8" />}
          {payment.reason && <p className="text-sm text-slate-700">{fmt(t.lg.reasonWas, { reason: payment.reason })}</p>}
          {payment.confirmedByName && <p className="text-xs text-slate-600">{fmt(t.fi.confirmedBy, { name: payment.confirmedByName })}</p>}
          {error && <Alert tone="danger">{error}</Alert>}
          {payment.status === "confirmed" && free > 0 && can("ledger:post") && (
            candidates.length === 0 ? <p className="text-sm text-slate-700">{t.fi.nothingToSettle}</p> : (
              <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void run(() => post("/api/v1/finance/allocations", { paymentId: payment.id, documentId: alloc.documentId, amount: alloc.amount.trim() })); }}>
                <Field label={t.fi.settle} htmlFor={`${uid}-d`}>
                  <Select id={`${uid}-d`} value={alloc.documentId} onChange={(e) => pick(e.target.value)} required>
                    <option value="">{t.common.none}</option>
                    {candidates.map((d) => <option key={d.id} value={d.id}>{d.number} · {fmt(t.fi.openAmount, { amount: money(d.openAmount, d.currency) })}</option>)}
                  </Select>
                </Field>
                <Field label={t.lg.amount} htmlFor={`${uid}-a`}><Input id={`${uid}-a`} dir="ltr" inputMode="decimal" className="w-32" value={alloc.amount} onChange={(e) => setAlloc({ ...alloc, amount: e.target.value })} required /></Field>
                <Button type="submit" loading={busy} disabled={!alloc.documentId || !cents(alloc.amount)}>{t.fi.allocate}</Button>
              </form>
            )
          )}
          {!ask && (
            <div className="flex flex-wrap gap-2">
              {payment.status === "recorded" && can("ledger:post") && (me?.isOwner || !own) && <Button loading={busy} onClick={() => void act("confirm")}>{t.fi.confirm}</Button>}
              {payment.status === "recorded" && can("ledger:create") && <Button variant="ghost" loading={busy} onClick={() => void act("discard")}>{t.lg.discard}</Button>}
              {payment.status === "confirmed" && can("ledger:reverse") && <Button variant="ghost" onClick={() => setAsk(true)}>{t.lg.reverse}</Button>}
            </div>
          )}
          {payment.status === "recorded" && own && !me?.isOwner && <p className="text-xs text-slate-600">{t.fi.otherConfirms}</p>}
          {ask && (
            <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void act("reverse"); }}>
              <Field label={t.lg.reverseReason} htmlFor={`${uid}-r`}><Input id={`${uid}-r`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} required /></Field>
              <Button type="submit" loading={busy} disabled={reason.trim().length < 3}>{t.lg.reverse}</Button>
              <Button variant="ghost" onClick={() => setAsk(false)}>{t.common.cancel}</Button>
            </form>
          )}
        </div>
      )}
    </li>
  );
}

type DocDraft = { kind: DocKind; party: string; currency: string; docDate: string; dueDate: string; memo: string; externalRef: string; creditFor: FinanceDocument | null; lines: LineForm[] };
const blankDoc = (kind: DocKind = "sales_invoice"): DocDraft => ({ kind, party: "", currency: "EUR", docDate: today(), dueDate: "", memo: "", externalRef: "", creditFor: null, lines: [blankLine()] });

function DocForm({ entityId, draft, setDraft, parties, accounts, onDone, onCancel }: {
  entityId: string; draft: DocDraft; setDraft: (d: DocDraft) => void; parties: Pick[]; accounts: LedgerAccount[]; onDone: () => void; onCancel: () => void;
}) {
  const { t } = useI18n();
  const uid = useId();
  const { busy, error, run } = useRun(onDone);
  const sales = sideOf(draft.kind) === "receivable";
  const usable = accounts.filter((a) => a.active && (sales ? a.kind === "income" : a.kind === "expense" || a.kind === "asset"));
  const choices = parties.filter((p) => (sales ? p.kind !== "supplier" : p.kind !== "candidate"));
  const total = draft.lines.reduce((s, l) => s + cents(l.amount), 0);
  const setLine = (i: number, patch: Partial<LineForm>) => setDraft({ ...draft, lines: draft.lines.map((l, k) => (k === i ? { ...l, ...patch } : l)) });
  async function submit(e: FormEvent) {
    e.preventDefault();
    const [kind, id] = draft.party.split(":");
    await run(() => post("/api/v1/finance/documents", {
      legalEntityId: entityId, kind: draft.kind, partyKind: kind, partyId: id, currency: draft.currency.trim(), docDate: draft.docDate,
      ...(draft.dueDate ? { dueDate: draft.dueDate } : {}), memo: draft.memo.trim(), ...(draft.externalRef.trim() ? { externalRef: draft.externalRef.trim() } : {}),
      ...(draft.creditFor ? { creditFor: draft.creditFor.id } : {}),
      lines: draft.lines.map((l) => ({ accountId: l.accountId, description: l.description.trim(), amount: l.amount.trim() })),
    }));
  }
  return (
    <Card className="p-4">
      <form onSubmit={submit} className="space-y-4" noValidate>
        {draft.creditFor && <Alert tone="info">{fmt(t.fi.creditFor, { number: draft.creditFor.number ?? "—", amount: money(draft.creditFor.openAmount, draft.creditFor.currency) })}</Alert>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t.fi.kind} htmlFor={`${uid}-k`}>
            <Select id={`${uid}-k`} value={draft.kind} disabled={!!draft.creditFor} onChange={(e) => setDraft({ ...blankDoc(e.target.value as DocKind), currency: draft.currency })}>
              {(["sales_invoice", "credit_note", "supplier_bill", "supplier_credit"] as const).map((k) => <option key={k} value={k}>{t.fi.kinds[k]}</option>)}
            </Select>
          </Field>
          <Field label={t.fi.party} htmlFor={`${uid}-p`}>
            <Select id={`${uid}-p`} value={draft.party} disabled={!!draft.creditFor} onChange={(e) => setDraft({ ...draft, party: e.target.value })} required>
              <option value="">{t.common.none}</option>
              {choices.map((p) => <option key={`${p.kind}:${p.id}`} value={`${p.kind}:${p.id}`}>{partyLabel(t, p)}</option>)}
            </Select>
          </Field>
          <Field label={t.lg.currency} htmlFor={`${uid}-c`}><Input id={`${uid}-c`} dir="ltr" maxLength={3} value={draft.currency} disabled={!!draft.creditFor} onChange={(e) => setDraft({ ...draft, currency: e.target.value })} required /></Field>
          <Field label={t.lg.date} htmlFor={`${uid}-d`}><DateInput id={`${uid}-d`} value={draft.docDate} onChange={(e) => setDraft({ ...draft, docDate: e.target.value })} required /></Field>
          <Field label={t.fi.dueDate} htmlFor={`${uid}-due`}><DateInput id={`${uid}-due`} value={draft.dueDate} onChange={(e) => setDraft({ ...draft, dueDate: e.target.value })} /></Field>
          <Field label={t.fi.memo} htmlFor={`${uid}-m`}><Input id={`${uid}-m`} value={draft.memo} onChange={(e) => setDraft({ ...draft, memo: e.target.value })} maxLength={500} required /></Field>
          {!sales && <Field label={t.fi.externalRef} htmlFor={`${uid}-x`}><Input id={`${uid}-x`} dir="auto" value={draft.externalRef} onChange={(e) => setDraft({ ...draft, externalRef: e.target.value })} maxLength={120} /></Field>}
        </div>
        <fieldset className="space-y-3">
          <legend className="text-sm font-semibold text-navy-900">{t.lg.lines}</legend>
          {!usable.length && <p className="text-sm text-slate-700">{sales ? t.fi.noIncomeAccount : t.fi.noExpenseAccount}</p>}
          {draft.lines.map((l, i) => (
            <div key={i} className="grid items-end gap-2 rounded-md border border-slate-200 p-2 sm:grid-cols-[2fr_2fr_1fr_auto]" data-testid="fin-line-form">
              <Field label={t.fi.description} htmlFor={`${uid}-ld${i}`}><Input id={`${uid}-ld${i}`} value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} maxLength={300} required /></Field>
              <Field label={t.lg.account} htmlFor={`${uid}-la${i}`}>
                <Select id={`${uid}-la${i}`} value={l.accountId} onChange={(e) => setLine(i, { accountId: e.target.value })} required>
                  <option value="">{t.common.none}</option>
                  {usable.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
                </Select>
              </Field>
              <Field label={t.lg.amount} htmlFor={`${uid}-lv${i}`}><Input id={`${uid}-lv${i}`} dir="ltr" inputMode="decimal" value={l.amount} onChange={(e) => setLine(i, { amount: e.target.value })} required /></Field>
              <Button variant="ghost" aria-label={fmt(t.lg.removeLine, { n: i + 1 })} disabled={draft.lines.length <= 1}
                onClick={() => setDraft({ ...draft, lines: draft.lines.filter((_, k) => k !== i) })}><Trash2 className="size-4" aria-hidden /></Button>
            </div>
          ))}
          <Button variant="ghost" onClick={() => setDraft({ ...draft, lines: [...draft.lines, blankLine()] })}><Plus className="size-4" aria-hidden />{t.lg.addLine}</Button>
        </fieldset>
        <p className="text-sm font-semibold text-navy-900" aria-live="polite" dir="ltr" data-testid="fin-form-total">{t.fi.total}: {fromCents(total)} {draft.currency.toUpperCase()}</p>
        {error && <Alert tone="danger">{error}</Alert>}
        <div className="flex gap-2">
          <Button type="submit" loading={busy} disabled={!draft.party || !total}>{t.lg.saveDraft}</Button>
          <Button variant="ghost" onClick={onCancel}>{t.common.cancel}</Button>
        </div>
      </form>
    </Card>
  );
}

type PayKind = "received_receivable" | "paid_receivable" | "paid_payable" | "received_payable";
function PaymentForm({ entityId, parties, cashAccounts, onDone, onCancel }: { entityId: string; parties: Pick[]; cashAccounts: LedgerAccount[]; onDone: () => void; onCancel: () => void }) {
  const { t } = useI18n();
  const uid = useId();
  const { busy, error, run } = useRun(onDone);
  const [f, setF] = useState({ kind: "received_receivable" as PayKind, party: "", currency: "EUR", amount: "", payDate: today(), cashAccountId: cashAccounts[0]?.id ?? "", reference: "" });
  const [direction, side] = f.kind.split("_") as ["received" | "paid", "receivable" | "payable"];
  const choices = parties.filter((p) => (side === "receivable" ? p.kind !== "supplier" : p.kind !== "candidate"));
  return (
    <Card className="p-4">
      <form className="space-y-4" noValidate onSubmit={(e) => {
        e.preventDefault();
        const [kind, id] = f.party.split(":");
        void run(() => post("/api/v1/finance/payments", {
          legalEntityId: entityId, direction, side, partyKind: kind, partyId: id, currency: f.currency.trim(), amount: f.amount.trim(), payDate: f.payDate,
          cashAccountId: f.cashAccountId, ...(f.reference.trim() ? { reference: f.reference.trim() } : {}),
        }));
      }}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t.fi.payKind} htmlFor={`${uid}-k`}>
            <Select id={`${uid}-k`} value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as PayKind, party: "" })}>
              {(["received_receivable", "paid_receivable", "paid_payable", "received_payable"] as const).map((k) => <option key={k} value={k}>{t.fi.directions[k]}</option>)}
            </Select>
          </Field>
          <Field label={t.fi.party} htmlFor={`${uid}-p`}>
            <Select id={`${uid}-p`} value={f.party} onChange={(e) => setF({ ...f, party: e.target.value })} required>
              <option value="">{t.common.none}</option>
              {choices.map((p) => <option key={`${p.kind}:${p.id}`} value={`${p.kind}:${p.id}`}>{partyLabel(t, p)}</option>)}
            </Select>
          </Field>
          <Field label={t.lg.amount} htmlFor={`${uid}-a`}><Input id={`${uid}-a`} dir="ltr" inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} required /></Field>
          <Field label={t.lg.currency} htmlFor={`${uid}-c`}><Input id={`${uid}-c`} dir="ltr" maxLength={3} value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value })} required /></Field>
          <Field label={t.lg.date} htmlFor={`${uid}-d`}><DateInput id={`${uid}-d`} value={f.payDate} onChange={(e) => setF({ ...f, payDate: e.target.value })} required /></Field>
          <Field label={t.fi.cashAccount} htmlFor={`${uid}-b`}>
            <Select id={`${uid}-b`} value={f.cashAccountId} onChange={(e) => setF({ ...f, cashAccountId: e.target.value })} required>
              {cashAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
            </Select>
          </Field>
          <Field label={t.fi.reference} htmlFor={`${uid}-r`}><Input id={`${uid}-r`} dir="auto" value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} maxLength={120} /></Field>
        </div>
        <p className="text-sm text-slate-700">{t.fi.paymentNote}</p>
        {error && <Alert tone="danger">{error}</Alert>}
        <div className="flex gap-2">
          <Button type="submit" loading={busy} disabled={!f.party || !cents(f.amount) || !f.cashAccountId}>{t.fi.recordPayment}</Button>
          <Button variant="ghost" onClick={onCancel}>{t.common.cancel}</Button>
        </div>
      </form>
    </Card>
  );
}

/** The owner picks which accounts hold what partners owe (receivable) and what is owed to them (payable). */
function ControlAccounts({ entityId, settings, accounts, onChanged }: { entityId: string; settings: FinanceSettings; accounts: LedgerAccount[]; onChanged: () => void }) {
  const { t } = useI18n();
  const uid = useId();
  const { busy, error, run } = useRun(onChanged);
  const [f, setF] = useState({ receivableAccountId: settings?.receivableAccount.id ?? "", payableAccountId: settings?.payableAccount.id ?? "" });
  return (
    <Card className="space-y-3 p-4">
      <h2 className="text-base font-semibold text-navy-900">{t.fi.controlTitle}</h2>
      <p className="text-sm text-slate-700">{t.fi.controlBody}</p>
      {error && <Alert tone="danger">{error}</Alert>}
      <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void run(() => api("/api/v1/finance/settings", { method: "PUT", body: { legalEntityId: entityId, ...f }, idempotencyKey: newKey() })); }}>
        <Field label={t.fi.receivableAccount} htmlFor={`${uid}-r`}>
          <Select id={`${uid}-r`} value={f.receivableAccountId} onChange={(e) => setF({ ...f, receivableAccountId: e.target.value })} required>
            <option value="">{t.common.none}</option>
            {accounts.filter((a) => a.active && a.kind === "asset").map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
          </Select>
        </Field>
        <Field label={t.fi.payableAccount} htmlFor={`${uid}-p`}>
          <Select id={`${uid}-p`} value={f.payableAccountId} onChange={(e) => setF({ ...f, payableAccountId: e.target.value })} required>
            <option value="">{t.common.none}</option>
            {accounts.filter((a) => a.active && a.kind === "liability").map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
          </Select>
        </Field>
        <Button type="submit" loading={busy} disabled={!f.receivableAccountId || !f.payableAccountId}>{t.fi.saveControl}</Button>
      </form>
    </Card>
  );
}

function Suppliers({ entityId, suppliers, onChanged }: { entityId: string; suppliers: Supplier[]; onChanged: () => void }) {
  const { t } = useI18n();
  const { can } = useAuth();
  const uid = useId();
  const { busy, error, run } = useRun(onChanged);
  const [f, setF] = useState({ name: "", country: "" });
  return (
    <Card className="space-y-3 p-4">
      <h2 className="text-base font-semibold text-navy-900">{t.fi.suppliers}</h2>
      {suppliers.length === 0 ? <p className="text-sm text-slate-700">{t.fi.noSuppliers}</p> : (
        <ul className="text-sm text-slate-800">{suppliers.map((s) => <li key={s.id} className="py-1"><bdi>{s.name}</bdi>{s.country ? ` · ${s.country}` : ""}</li>)}</ul>
      )}
      {error && <Alert tone="danger">{error}</Alert>}
      {can("ledger:create") && (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void run(() => post("/api/v1/finance/suppliers", { legalEntityId: entityId, name: f.name.trim(), ...(f.country.trim() ? { country: f.country.trim() } : {}) })).then((ok) => ok && setF({ name: "", country: "" })); }}>
          <Field label={t.lg.name} htmlFor={`${uid}-n`}><Input id={`${uid}-n`} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={160} required /></Field>
          <Field label={t.fi.country} htmlFor={`${uid}-c`}><Input id={`${uid}-c`} dir="ltr" className="w-20" maxLength={2} value={f.country} onChange={(e) => setF({ ...f, country: e.target.value })} /></Field>
          <Button type="submit" loading={busy} disabled={f.name.trim().length < 2}>{t.fi.addSupplier}</Button>
        </form>
      )}
    </Card>
  );
}

export default function FinancePage() {
  const { t } = useI18n();
  const { state, can } = useAuth();
  const uid = useId();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const [entities, setEntities] = useState<Entity[]>([]);
  const [entityId, setEntityId] = useState("");
  const [tab, setTab] = useState<"documents" | "payments">("documents");
  const [side, setSide] = useState<"" | "receivable" | "payable">("");
  const [filter, setFilter] = useState<"" | "open" | "unpaid" | "overdue" | "posted">("");
  const [direction, setDirection] = useState<"" | "received" | "paid">("");
  const [period, setPeriod] = useState<"" | "today" | "week" | "month" | "year">("");
  const [docs, setDocs] = useState<FinanceDocument[] | null>(null);
  const [payments, setPayments] = useState<Payment[] | null>(null);
  const [openDocs, setOpenDocs] = useState<FinanceDocument[]>([]);
  const [accounts, setAccounts] = useState<LedgerAccount[]>([]);
  const [settings, setSettings] = useState<FinanceSettings>(null);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [others, setOthers] = useState<Pick[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [form, setForm] = useState<null | "doc" | "payment">(null);
  const [draft, setDraft] = useState<DocDraft>(blankDoc());

  // A dashboard number links here with the filters that define it (?tab=&side=&status=&direction=&period=), so the list is its own definition.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get("tab") === "payments") setTab("payments");
    const sd = q.get("side"); if (sd === "receivable" || sd === "payable") setSide(sd);
    const st = q.get("status"); if (st === "open" || st === "unpaid" || st === "overdue" || st === "posted") setFilter(st);
    const di = q.get("direction"); if (di === "received" || di === "paid") setDirection(di);
    const pe = q.get("period"); if (pe === "today" || pe === "week" || pe === "month" || pe === "year") setPeriod(pe);
  }, []);

  useEffect(() => {
    api<{ items: Entity[] }>("/api/v1/reference/entities").then((e) => { setEntities(e.items); if (e.items[0]) setEntityId(e.items[0].id); })
      .catch((e) => setError(errorMessage(t, e)));
  }, [t]);

  const load = useCallback(async () => {
    if (!entityId) return;
    try {
      const q = `legalEntityId=${entityId}`;
      const dq = `${q}${side ? `&side=${side}` : ""}${filter ? `&status=${filter}` : ""}`;
      const [d, p, u, a, s, sup] = await Promise.all([
        api<{ items: FinanceDocument[] }>(`/api/v1/finance/documents?${dq}`),
        api<{ items: Payment[] }>(`/api/v1/finance/payments?${q}${side ? `&side=${side}` : ""}${direction ? `&direction=${direction}` : ""}${period ? `&period=${period}` : ""}`),
        api<{ items: FinanceDocument[] }>(`/api/v1/finance/documents?${q}&status=unpaid&limit=200`),
        api<{ items: LedgerAccount[] }>(`/api/v1/ledger/accounts?${q}`),
        api<{ settings: FinanceSettings }>(`/api/v1/finance/settings?${q}`),
        api<{ items: Supplier[] }>(`/api/v1/finance/suppliers?${q}`),
      ]);
      setDocs(d.items); setPayments(p.items); setOpenDocs(u.items); setAccounts(a.items); setSettings(s.settings); setSuppliers(sup.items);
    } catch (err) { setError(errorMessage(t, err)); }
  }, [entityId, side, filter, direction, period, t]);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (!entityId) return;
    Promise.all([
      can("agency:view") ? api<{ items: Agency[] }>("/api/v1/agencies?limit=200").then((r) => r.items) : Promise.resolve([] as Agency[]),
      can("employer:view") ? api<{ items: Employer[] }>("/api/v1/employers?limit=200").then((r) => r.items) : Promise.resolve([] as Employer[]),
    ]).then(([ag, em]) => setOthers([
      ...ag.filter((x) => x.legalEntityId === entityId).map((x) => ({ kind: "agency" as const, id: x.id, name: x.name })),
      ...em.filter((x) => x.legalEntityId === entityId).map((x) => ({ kind: "employer" as const, id: x.id, name: x.name })),
    ])).catch(() => setOthers([]));
  }, [entityId, can]);

  const parties = useMemo<Pick[]>(() => [...others, ...suppliers.filter((s) => s.active).map((s) => ({ kind: "supplier" as const, id: s.id, name: s.name }))], [others, suppliers]);
  const cashAccounts = accounts.filter((a) => a.active && a.kind === "asset" && a.id !== settings?.receivableAccount.id);
  const done = (msg: string) => { setForm(null); setDraft(blankDoc()); setOk(msg); void load(); };
  const credit = (d: FinanceDocument) => {
    setTab("documents");
    setDraft({ ...blankDoc(d.kind === "sales_invoice" ? "credit_note" : "supplier_credit"), party: `${d.party.kind}:${d.party.id}`, currency: d.currency, creditFor: d, memo: fmt(t.fi.creditMemo, { number: d.number ?? "" }) });
    setForm("doc");
  };
  const canCreate = can("ledger:create");

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-navy-900">{t.fi.title}</h1>
          <p className="mt-1 max-w-2xl text-sm text-slate-700">{t.fi.subtitle}</p>
        </div>
        {canCreate && !form && (
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => { setDraft(blankDoc()); setForm("doc"); setTab("documents"); }} disabled={!settings}><Plus className="size-4" aria-hidden />{t.fi.newDocument}</Button>
            <Button variant="secondary" onClick={() => { setForm("payment"); setTab("payments"); }} disabled={!settings || !cashAccounts.length}><Plus className="size-4" aria-hidden />{t.fi.recordPayment}</Button>
          </div>
        )}
      </header>
      {entities.length > 1 && (
        <Field label={t.ag.entity} htmlFor={`${uid}-ent`}>
          <Select id={`${uid}-ent`} value={entityId} onChange={(e) => setEntityId(e.target.value)}>{entities.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select>
        </Field>
      )}
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {error && <Alert tone="danger">{error}</Alert>}
      {docs !== null && !settings && (isOwner
        ? <ControlAccounts entityId={entityId} settings={settings} accounts={accounts} onChanged={() => { setOk(t.fi.controlSaved); void load(); }} />
        : <Alert tone="info">{t.fi.notSetUp}</Alert>)}

      {form === "doc" && <DocForm entityId={entityId} draft={draft} setDraft={setDraft} parties={parties} accounts={accounts} onDone={() => done(t.fi.docSaved)} onCancel={() => setForm(null)} />}
      {form === "payment" && <PaymentForm entityId={entityId} parties={parties} cashAccounts={cashAccounts} onDone={() => done(t.fi.paymentSaved)} onCancel={() => setForm(null)} />}

      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex gap-2" role="group" aria-label={t.fi.title}>
          <Button variant={tab === "documents" ? "primary" : "ghost"} aria-pressed={tab === "documents"} onClick={() => setTab("documents")}>{t.fi.documents}</Button>
          <Button variant={tab === "payments" ? "primary" : "ghost"} aria-pressed={tab === "payments"} onClick={() => setTab("payments")}>{t.fi.payments}</Button>
        </div>
        <div className="flex flex-wrap gap-2">
          <Field label={t.fi.sideLabel} htmlFor={`${uid}-side`}>
            <Select id={`${uid}-side`} value={side} onChange={(e) => setSide(e.target.value as typeof side)}>
              <option value="">{t.lg.allEntries}</option><option value="receivable">{t.fi.receivable}</option><option value="payable">{t.fi.payable}</option>
            </Select>
          </Field>
          {tab === "documents" && (
            <Field label={t.lg.show} htmlFor={`${uid}-f`}>
              <Select id={`${uid}-f`} value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)}>
                <option value="">{t.lg.allEntries}</option><option value="open">{t.lg.waiting}</option><option value="unpaid">{t.fi.unpaid}</option><option value="overdue">{t.fi.overdue}</option><option value="posted">{t.fi.docStatus.posted}</option>
              </Select>
            </Field>
          )}
        </div>
      </div>

      {tab === "documents" ? (
        <Card className="p-4">
          {docs === null && !error ? <Skeleton className="h-24" /> : docs && docs.length === 0 ? <EmptyState title={t.fi.emptyDocs} body={t.fi.emptyDocsBody} /> : (
            <ul className="divide-y divide-slate-100">
              {docs?.map((d) => <DocRow key={`${d.id}-${d.version}-${d.openAmount}`} doc={d} onCredit={credit} onChanged={() => { setOk(t.fi.changed); void load(); }} />)}
            </ul>
          )}
        </Card>
      ) : (
        <Card className="p-4">
          {payments === null && !error ? <Skeleton className="h-24" /> : payments && payments.length === 0 ? <EmptyState title={t.fi.emptyPayments} body={t.fi.emptyPaymentsBody} /> : (
            <ul className="divide-y divide-slate-100">
              {payments?.map((p) => <PaymentRow key={`${p.id}-${p.version}-${p.unallocated}`} payment={p} openDocs={openDocs} onChanged={() => { setOk(t.fi.changed); void load(); }} />)}
            </ul>
          )}
        </Card>
      )}

      {entityId && <Suppliers entityId={entityId} suppliers={suppliers} onChanged={() => void load()} />}
      {isOwner && settings && <ControlAccounts entityId={entityId} settings={settings} accounts={accounts} onChanged={() => { setOk(t.fi.controlSaved); void load(); }} />}
    </div>
  );
}
