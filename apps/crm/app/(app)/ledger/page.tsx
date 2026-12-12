"use client";
import { patch } from "@/lib/patch";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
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
import { cents, fromCents, type EntryStatus, type JournalEntry, type LedgerAccount, type LedgerPeriod, type TrialRow } from "@/lib/ledger";
import { DateInput } from "@/components/date-input";

type Entity = { id: string; name: string };
type Party = { kind: "agency" | "employer"; id: string; name: string };
type LineForm = { accountId: string; side: "debit" | "credit"; amount: string; currency: string; party: string };
const today = () => new Date().toISOString().slice(0, 10);
const blankLine = (side: "debit" | "credit"): LineForm => ({ accountId: "", side, amount: "", currency: "EUR", party: "" });
const TONE: Record<EntryStatus, Tone> = { draft: "neutral", submitted: "attention", approved: "info", posted: "success", reversed: "done", discarded: "done" };

/** One entry: its lines and the next steps the user is allowed to take. */
function EntryRow({ entry, entityId, onChanged }: { entry: JournalEntry; entityId: string; onChanged: () => void }) {
  const { t, locale } = useI18n();
  const { can, state } = useAuth();
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState<JournalEntry | null>(null);
  const [ask, setAsk] = useState<null | "return" | "reverse">(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const me = state.status === "authed" ? state.me : null;

  useEffect(() => {
    if (!open || full) return;
    api<JournalEntry>(`/api/v1/ledger/entries/${entry.id}`).then(setFull).catch((e) => setError(errorMessage(t, e)));
  }, [open, full, entry.id, t]);

  async function run(action: string, e?: FormEvent) {
    e?.preventDefault();
    setBusy(true); setError(null);
    try {
      if (action === "reverse") {
        await api(`/api/v1/ledger/entries/${entry.id}/reverse`, { method: "POST", body: { version: entry.version, reason: reason.trim() }, idempotencyKey: newKey() });
      } else {
        await api(`/api/v1/ledger/entries/${entry.id}/action`, { method: "POST", body: { version: entry.version, action, ...(reason.trim() ? { reason: reason.trim() } : {}) }, idempotencyKey: newKey() });
      }
      setAsk(null); setReason(""); setFull(null); onChanged();
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }
  const canCreate = can("ledger:create"), canApprove = can("ledger:approve"), canPost = can("ledger:post"), canReverse = can("ledger:reverse");
  const own = entry.createdByName === me?.displayName;
  void entityId;
  return (
    <li className="py-3" data-testid="ledger-entry" data-status={entry.status}>
      <button type="button" className="flex w-full min-h-11 flex-wrap items-start justify-between gap-3 text-start" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="min-w-0">
          <span className="block font-semibold text-navy-900"><bdi>{entry.memo}</bdi></span>
          <span className="block text-sm text-slate-700" dir="auto">
            {entry.entryNo ?? t.lg.noNumber} · {day(entry.entryDate, locale)}{entry.createdByName ? <> · <bdi>{entry.createdByName}</bdi></> : null}
          </span>
        </span>
        <span className="flex flex-col items-end gap-1">
          <span className="font-semibold text-navy-900" dir="ltr">{entry.totals.map((x) => money(x.debit, x.currency)).join(" · ") || "—"}</span>
          <span className="flex gap-2">
            <StatusChip tone={TONE[entry.status]}>{t.lg.status[entry.status]}</StatusChip>
            {entry.unbalancedCurrencies.length > 0 && <StatusChip tone="warning">{t.lg.unbalanced}</StatusChip>}
            {entry.sourceType === "reversal" && <StatusChip tone="neutral">{t.lg.reversal}</StatusChip>}
          </span>
        </span>
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          {!full ? <Skeleton className="h-16" /> : (
            <table className="w-full text-sm">
              <thead><tr className="text-slate-600"><th className="py-1 text-start font-medium">{t.lg.account}</th><th className="py-1 text-start font-medium">{t.lg.partner}</th>
                <th className="py-1 text-end font-medium">{t.lg.debit}</th><th className="py-1 text-end font-medium">{t.lg.credit}</th></tr></thead>
              <tbody>
                {full.lines?.map((l) => (
                  <tr key={l.id} className="border-t border-slate-100">
                    <td className="py-1"><span dir="ltr">{l.account.code}</span> <bdi>{l.account.name}</bdi></td>
                    <td className="py-1"><bdi>{l.party ? (l.party.name ?? t.common.none) : t.common.none}</bdi></td>
                    <td className="py-1 text-end" dir="ltr">{cents(l.debit) ? money(l.debit, l.currency) : ""}</td>
                    <td className="py-1 text-end" dir="ltr">{cents(l.credit) ? money(l.credit, l.currency) : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {entry.reason && <p className="text-sm text-slate-700">{fmt(t.lg.reasonWas, { reason: entry.reason })}</p>}
          {entry.approvedByName && <p className="text-xs text-slate-600">{fmt(t.lg.approvedBy, { name: entry.approvedByName })}{entry.postedByName ? ` · ${fmt(t.lg.postedBy, { name: entry.postedByName })}` : ""}</p>}
          {error && <Alert tone="danger">{error}</Alert>}
          {!ask && (
            <div className="flex flex-wrap gap-2">
              {entry.status === "draft" && canCreate && <Button loading={busy} onClick={() => void run("submit")}>{t.lg.submit}</Button>}
              {entry.status === "submitted" && canApprove && (me?.isOwner || !own) && <Button loading={busy} onClick={() => void run("approve")}>{t.lg.approve}</Button>}
              {entry.status === "approved" && canPost && <Button loading={busy} onClick={() => void run("post")}>{t.lg.post}</Button>}
              {(entry.status === "submitted" || entry.status === "approved") && canApprove && <Button variant="ghost" onClick={() => setAsk("return")}>{t.lg.return}</Button>}
              {entry.status === "draft" && canCreate && <Button variant="ghost" loading={busy} onClick={() => void run("discard")}>{t.lg.discard}</Button>}
              {entry.status === "posted" && canReverse && <Button variant="ghost" onClick={() => setAsk("reverse")}>{t.lg.reverse}</Button>}
            </div>
          )}
          {entry.status === "submitted" && own && !me?.isOwner && <p className="text-xs text-slate-600">{t.lg.otherApproves}</p>}
          {ask && (
            <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => void run(ask, e)}>
              <Field label={ask === "reverse" ? t.lg.reverseReason : t.lg.returnReason} htmlFor={`${uid}-r`}>
                <Input id={`${uid}-r`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} required />
              </Field>
              <Button type="submit" loading={busy} disabled={reason.trim().length < 3}>{ask === "reverse" ? t.lg.reverse : t.lg.return}</Button>
              <Button variant="ghost" onClick={() => setAsk(null)}>{t.common.cancel}</Button>
            </form>
          )}
        </div>
      )}
    </li>
  );
}

/** The owner's setup: chart of accounts and accounting periods. */
function Setup({ entityId, accounts, periods, onChanged }: { entityId: string; accounts: LedgerAccount[]; periods: LedgerPeriod[]; onChanged: () => void }) {
  const { t, locale } = useI18n();
  const uid = useId();
  const [acc, setAcc] = useState({ code: "", name: "", kind: "asset" });
  const [per, setPer] = useState({ startsOn: "", endsOn: "" });
  const [reopen, setReopen] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await fn(); onChanged(); return true; } catch (e) { setError(errorMessage(t, e)); return false; } finally { setBusy(false); }
  };
  return (
    <Card className="space-y-4 p-4">
      <h2 className="text-base font-semibold text-navy-900">{t.lg.setup}</h2>
      {error && <Alert tone="danger">{error}</Alert>}
      <div>
        <h3 className="text-sm font-semibold text-navy-900">{t.lg.accounts}</h3>
        <ul className="mt-1 text-sm text-slate-800">
          {accounts.map((a) => (
            <li key={a.id} className="flex min-h-11 items-center justify-between gap-2">
              <span><span dir="ltr">{a.code}</span> <bdi>{a.name}</bdi> · {t.lg.kinds[a.kind]}{a.active ? "" : ` · ${t.lg.inactive}`}</span>
              <Button variant="ghost" loading={busy} onClick={() => void go(() => api(`/api/v1/ledger/accounts/${a.id}/active`, { method: "POST", body: { active: !a.active }, idempotencyKey: newKey() }))}>
                {a.active ? t.lg.deactivate : t.lg.activate}
              </Button>
            </li>
          ))}
        </ul>
        <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void go(() => api("/api/v1/ledger/accounts", { method: "POST", body: { legalEntityId: entityId, ...acc }, idempotencyKey: newKey() })).then((ok) => ok && setAcc({ code: "", name: "", kind: "asset" })); }}>
          <Field label={t.lg.code} htmlFor={`${uid}-c`}><Input id={`${uid}-c`} dir="ltr" className="w-24" value={acc.code} onChange={(e) => setAcc({ ...acc, code: e.target.value })} required /></Field>
          <Field label={t.lg.name} htmlFor={`${uid}-n`}><Input id={`${uid}-n`} value={acc.name} onChange={(e) => setAcc({ ...acc, name: e.target.value })} required /></Field>
          <Field label={t.lg.kind} htmlFor={`${uid}-k`}>
            <Select id={`${uid}-k`} value={acc.kind} onChange={(e) => setAcc({ ...acc, kind: e.target.value })}>
              {(["asset", "liability", "equity", "income", "expense"] as const).map((k) => <option key={k} value={k}>{t.lg.kinds[k]}</option>)}
            </Select>
          </Field>
          <Button type="submit" loading={busy}>{t.lg.addAccount}</Button>
        </form>
      </div>
      <div>
        <h3 className="text-sm font-semibold text-navy-900">{t.lg.periods}</h3>
        <ul className="mt-1 text-sm text-slate-800">
          {periods.map((p) => (
            <li key={p.id} className="py-1" data-testid="ledger-period" data-status={p.status}>
              <div className="flex min-h-11 flex-wrap items-center justify-between gap-2">
                <span>{fmt(t.lg.periodRange, { from: day(p.startsOn, locale), to: day(p.endsOn, locale) })} · {p.status === "open" ? t.lg.open : t.lg.closed}</span>
                {p.status === "open"
                  ? <Button variant="ghost" loading={busy} onClick={() => void go(() => api(`/api/v1/ledger/periods/${p.id}/status`, { method: "POST", body: { version: p.version, status: "closed" }, idempotencyKey: newKey() }))}>{t.lg.close}</Button>
                  : <Button variant="ghost" onClick={() => setReopen(p.id)}>{t.lg.reopen}</Button>}
              </div>
              {reopen === p.id && (
                <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void go(() => api(`/api/v1/ledger/periods/${p.id}/status`, { method: "POST", body: { version: p.version, status: "open", reason: reason.trim() }, idempotencyKey: newKey() })).then((ok) => { if (ok) { setReopen(null); setReason(""); } }); }}>
                  <Field label={t.lg.reopenReason} htmlFor={`${uid}-rr`}><Input id={`${uid}-rr`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} /></Field>
                  <Button type="submit" loading={busy} disabled={reason.trim().length < 3}>{t.lg.reopen}</Button>
                  <Button variant="ghost" onClick={() => setReopen(null)}>{t.common.cancel}</Button>
                </form>
              )}
            </li>
          ))}
        </ul>
        <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void go(() => api("/api/v1/ledger/periods", { method: "POST", body: { legalEntityId: entityId, ...per }, idempotencyKey: newKey() })).then((ok) => ok && setPer({ startsOn: "", endsOn: "" })); }}>
          <Field label={t.lg.startsOn} htmlFor={`${uid}-s`}><DateInput id={`${uid}-s`} value={per.startsOn} onChange={(e) => setPer({ ...per, startsOn: e.target.value })} required /></Field>
          <Field label={t.lg.endsOn} htmlFor={`${uid}-e`}><DateInput id={`${uid}-e`} value={per.endsOn} onChange={(e) => setPer({ ...per, endsOn: e.target.value })} required /></Field>
          <Button type="submit" loading={busy}>{t.lg.addPeriod}</Button>
        </form>
      </div>
    </Card>
  );
}

export default function LedgerPage() {
  const { t } = useI18n();
  const { state, can } = useAuth();
  const uid = useId();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const [entities, setEntities] = useState<Entity[]>([]);
  const [entityId, setEntityId] = useState("");
  const [filter, setFilter] = useState<"open" | "posted" | "">("");
  const [entries, setEntries] = useState<JournalEntry[] | null>(null);
  const [accounts, setAccounts] = useState<LedgerAccount[]>([]);
  const [periods, setPeriods] = useState<LedgerPeriod[]>([]);
  const [trial, setTrial] = useState<{ items: TrialRow[]; totals: Array<{ currency: string; debit: string; credit: string }> } | null>(null);
  const [parties, setParties] = useState<Party[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ entryDate: today(), memo: "", lines: [blankLine("debit"), blankLine("credit")] });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ items: Entity[] }>("/api/v1/reference/entities").then((e) => { setEntities(e.items); if (e.items[0]) setEntityId(e.items[0].id); })
      .catch((e) => setError(errorMessage(t, e)));
  }, [t]);

  const load = useCallback(async () => {
    if (!entityId) return;
    try {
      const q = `legalEntityId=${entityId}`;
      const [e, a, p, tb] = await Promise.all([
        api<{ items: JournalEntry[] }>(`/api/v1/ledger/entries?${q}${filter ? `&status=${filter}` : ""}`),
        api<{ items: LedgerAccount[] }>(`/api/v1/ledger/accounts?${q}`),
        api<{ items: LedgerPeriod[] }>(`/api/v1/ledger/periods?${q}`),
        api<{ items: TrialRow[]; totals: Array<{ currency: string; debit: string; credit: string }> }>(`/api/v1/ledger/trial-balance?${q}`),
      ]);
      setEntries(e.items); setAccounts(a.items); setPeriods(p.items); setTrial(tb);
    } catch (err) { setError(errorMessage(t, err)); }
  }, [entityId, filter, t]);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (!open || parties.length) return;
    Promise.all([
      can("agency:view") ? api<{ items: Agency[] }>("/api/v1/agencies?limit=200").then((r) => r.items) : Promise.resolve([] as Agency[]),
      can("employer:view") ? api<{ items: Employer[] }>("/api/v1/employers?limit=200").then((r) => r.items) : Promise.resolve([] as Employer[]),
    ]).then(([ag, em]) => setParties([
      ...ag.filter((x) => x.legalEntityId === entityId).map((x) => ({ kind: "agency" as const, id: x.id, name: x.name })),
      ...em.filter((x) => x.legalEntityId === entityId).map((x) => ({ kind: "employer" as const, id: x.id, name: x.name })),
    ])).catch(() => setParties([]));
  }, [open, parties.length, entityId, can]);

  const sums = form.lines.reduce<Record<string, { d: number; c: number }>>((s, l) => {
    const cur = l.currency.trim().toUpperCase() || "—";
    s[cur] ??= { d: 0, c: 0 };
    if (l.side === "debit") s[cur]!.d += cents(l.amount); else s[cur]!.c += cents(l.amount);
    return s;
  }, {});
  const balanced = Object.values(sums).every((x) => x.d === x.c && x.d > 0);
  const setLine = (i: number, patch: Partial<LineForm>) => setForm({ ...form, lines: form.lines.map((l, k) => (k === i ? { ...l, ...patch } : l)) });

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setOk(null);
    try {
      const lines = form.lines.map((l) => {
        const [kind, id] = l.party ? l.party.split(":") : [];
        return { accountId: l.accountId, [l.side]: l.amount.trim(), currency: l.currency.trim(), ...(kind && id ? { partyKind: kind, partyId: id } : {}) };
      });
      await api("/api/v1/ledger/entries", { method: "POST", body: { legalEntityId: entityId, entryDate: form.entryDate, memo: form.memo.trim(), lines }, idempotencyKey: newKey() });
      setForm({ entryDate: today(), memo: "", lines: [blankLine("debit"), blankLine("credit")] }); setOpen(false); setOk(t.lg.createdOk);
      await load();
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }

  const active = accounts.filter((a) => a.active);
  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-navy-900">{t.lg.title}</h1>
          <p className="mt-1 max-w-2xl text-sm text-slate-700">{t.lg.subtitle}</p>
        </div>
        {can("ledger:create") && !open && <Button onClick={() => setOpen(true)} disabled={!active.length}><Plus className="size-4" aria-hidden />{t.lg.add}</Button>}
      </header>
      {entities.length > 1 && (
        <Field label={t.ag.entity} htmlFor={`${uid}-ent`}>
          <Select id={`${uid}-ent`} value={entityId} onChange={(e) => setEntityId(e.target.value)}>{entities.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select>
        </Field>
      )}
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {error && <Alert tone="danger">{error}</Alert>}

      {open && (
        <Card className="p-4">
          <form onSubmit={create} className="space-y-4" noValidate>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t.lg.date} htmlFor={`${uid}-d`}><DateInput id={`${uid}-d`} value={form.entryDate} onChange={(e) => setForm(patch({ entryDate: e.target.value }))} required /></Field>
              <Field label={t.lg.memo} htmlFor={`${uid}-m`}><Input id={`${uid}-m`} value={form.memo} onChange={(e) => setForm(patch({ memo: e.target.value }))} maxLength={500} required /></Field>
            </div>
            <fieldset className="space-y-3">
              <legend className="text-sm font-semibold text-navy-900">{t.lg.lines}</legend>
              {form.lines.map((l, i) => (
                <div key={i} className="grid items-end gap-2 rounded-md border border-slate-200 p-2 sm:grid-cols-[2fr_1fr_1fr_5rem_2fr_auto]" data-testid="ledger-line-form">
                  <Field label={t.lg.account} htmlFor={`${uid}-a${i}`}>
                    <Select id={`${uid}-a${i}`} value={l.accountId} onChange={(e) => setLine(i, { accountId: e.target.value })} required>
                      <option value="">{t.common.none}</option>
                      {active.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
                    </Select>
                  </Field>
                  <Field label={t.lg.side} htmlFor={`${uid}-s${i}`}>
                    <Select id={`${uid}-s${i}`} value={l.side} onChange={(e) => setLine(i, { side: e.target.value as "debit" | "credit" })}>
                      <option value="debit">{t.lg.debit}</option><option value="credit">{t.lg.credit}</option>
                    </Select>
                  </Field>
                  <Field label={t.lg.amount} htmlFor={`${uid}-v${i}`}><Input id={`${uid}-v${i}`} inputMode="decimal" dir="ltr" value={l.amount} onChange={(e) => setLine(i, { amount: e.target.value })} required /></Field>
                  <Field label={t.lg.currency} htmlFor={`${uid}-c${i}`}><Input id={`${uid}-c${i}`} dir="ltr" maxLength={3} value={l.currency} onChange={(e) => setLine(i, { currency: e.target.value })} required /></Field>
                  <Field label={t.lg.partnerOptional} htmlFor={`${uid}-p${i}`}>
                    <Select id={`${uid}-p${i}`} value={l.party} onChange={(e) => setLine(i, { party: e.target.value })}>
                      <option value="">{t.common.none}</option>
                      {parties.map((p) => <option key={p.id} value={`${p.kind}:${p.id}`}>{p.name} ({p.kind === "agency" ? t.lg.agency : t.lg.employer})</option>)}
                    </Select>
                  </Field>
                  <Button variant="ghost" aria-label={fmt(t.lg.removeLine, { n: i + 1 })} disabled={form.lines.length <= 2}
                    onClick={() => setForm({ ...form, lines: form.lines.filter((_, k) => k !== i) })}><Trash2 className="size-4" aria-hidden /></Button>
                </div>
              ))}
              <Button variant="ghost" onClick={() => setForm({ ...form, lines: [...form.lines, blankLine("credit")] })}><Plus className="size-4" aria-hidden />{t.lg.addLine}</Button>
            </fieldset>
            <div aria-live="polite" className="text-sm" data-testid="ledger-form-totals">
              {Object.entries(sums).map(([cur, s]) => (
                <p key={cur} dir="ltr" className={s.d === s.c ? "text-slate-700" : "font-semibold text-red-700"}>
                  {cur}: {t.lg.debit} {fromCents(s.d)} · {t.lg.credit} {fromCents(s.c)}{s.d !== s.c ? ` · ${fmt(t.lg.difference, { n: fromCents(s.d - s.c) })}` : ""}
                </p>
              ))}
              {!balanced && <p className="text-slate-600">{t.lg.mustBalance}</p>}
            </div>
            <div className="flex gap-2">
              <Button type="submit" loading={busy}>{t.lg.saveDraft}</Button>
              <Button variant="ghost" onClick={() => setOpen(false)}>{t.common.cancel}</Button>
            </div>
          </form>
        </Card>
      )}

      <Card className="p-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <h2 className="text-base font-semibold text-navy-900">{t.lg.entries}</h2>
          <Field label={t.lg.show} htmlFor={`${uid}-f`}>
            <Select id={`${uid}-f`} value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)}>
              <option value="">{t.lg.allEntries}</option><option value="open">{t.lg.waiting}</option><option value="posted">{t.lg.status.posted}</option>
            </Select>
          </Field>
        </div>
        {entries === null && !error ? <Skeleton className="mt-3 h-24" /> : entries && entries.length === 0 ? (
          <EmptyState title={t.lg.emptyTitle} body={accounts.length ? t.lg.emptyBody : t.lg.noAccounts} />
        ) : (
          <ul className="divide-y divide-slate-100">
            {entries?.map((e) => <EntryRow key={`${e.id}-${e.version}`} entry={e} entityId={entityId} onChanged={() => { setOk(t.lg.changed); void load(); }} />)}
          </ul>
        )}
      </Card>

      <Card className="p-4">
        <h2 className="text-base font-semibold text-navy-900">{t.lg.trial}</h2>
        <p className="text-sm text-slate-600">{t.lg.trialNote}</p>
        {!trial ? <Skeleton className="mt-2 h-16" /> : trial.items.length === 0 ? <p className="mt-2 text-sm text-slate-700">{t.lg.trialEmpty}</p> : (
          <table className="mt-2 w-full text-sm" data-testid="trial-balance">
            <thead><tr className="text-slate-600"><th className="py-1 text-start font-medium">{t.lg.account}</th><th className="py-1 text-end font-medium">{t.lg.debit}</th>
              <th className="py-1 text-end font-medium">{t.lg.credit}</th><th className="py-1 text-end font-medium">{t.lg.balance}</th></tr></thead>
            <tbody>
              {trial.items.map((r) => (
                <tr key={`${r.account.id}-${r.currency}`} className="border-t border-slate-100">
                  <td className="py-1"><span dir="ltr">{r.account.code}</span> <bdi>{r.account.name}</bdi></td>
                  <td className="py-1 text-end" dir="ltr">{money(r.debit, r.currency)}</td>
                  <td className="py-1 text-end" dir="ltr">{money(r.credit, r.currency)}</td>
                  <td className="py-1 text-end font-semibold" dir="ltr">{r.balance.startsWith("-") ? `−${money(r.balance.slice(1), r.currency)}` : money(r.balance, r.currency)}</td>
                </tr>
              ))}
              {trial.totals.map((x) => (
                <tr key={x.currency} className="border-t-2 border-slate-300 font-semibold">
                  <td className="py-1">{fmt(t.lg.total, { currency: x.currency })}</td>
                  <td className="py-1 text-end" dir="ltr">{money(x.debit, x.currency)}</td>
                  <td className="py-1 text-end" dir="ltr">{money(x.credit, x.currency)}</td>
                  <td />
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {isOwner && entityId && <Setup entityId={entityId} accounts={accounts} periods={periods} onChanged={() => void load()} />}
    </div>
  );
}
