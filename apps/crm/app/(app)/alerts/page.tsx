"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Alert, Button, Card, EmptyState, Field, Input, Select, Skeleton, StatusChip, type Tone } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";

type Item = { key: string; kind: string; priority: "high" | "medium" | "low"; subject: { label: string }; params: Record<string, string | number | string[]>; href: string; dueDate: string | null; snoozed: boolean };
type Proposal = { id: string; summary: string; candidateId: string | null; expiresAt: string };
type Ask = { provider: string; understood: boolean; tool: string | null; data: any };

const TONE: Record<Item["priority"], Tone> = { high: "danger", medium: "attention", low: "info" };

/** Alerts worked out by fixed rules, what the assistant proposed for this person to approve, and a question box that answers from the same records. */
export default function AlertsPage() {
  const { t, f, date, locale } = useI18n();
  const [items, setItems] = useState<Item[] | null>(null);
  const [counts, setCounts] = useState({ high: 0, medium: 0, low: 0 });
  const [snoozedCount, setSnoozedCount] = useState(0);
  const [kind, setKind] = useState("");
  const [priority, setPriority] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [answer, setAnswer] = useState<Ask | null>(null);

  const load = useCallback(async () => {
    try {
      const q = new URLSearchParams();
      if (kind) q.set("kind", kind);
      if (priority) q.set("priority", priority);
      if (showHidden) q.set("includeSnoozed", "true");
      const [a, p] = await Promise.all([
        api<{ items: Item[]; counts: typeof counts; snoozedCount: number }>(`/api/v1/agent/alerts?${q}`),
        api<{ items: Proposal[] }>("/api/v1/agent/actions"),
      ]);
      setItems(a.items); setCounts(a.counts); setSnoozedCount(a.snoozedCount); setProposals(p.items); setError(null);
    } catch (e) { setError(errorMessage(t, e)); setItems([]); }
  }, [kind, priority, showHidden, t]);
  useEffect(() => { void load(); }, [load]);

  const sentence = (a: Item) => {
    const p = a.params;
    const template = a.kind === "payment_overdue" ? t.alerts.msg[p["side"] === "payable" ? "payment_overdue_payable" : "payment_overdue_receivable"]! : t.alerts.msg[a.kind]!;
    const vars: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(p)) vars[k] = Array.isArray(v) ? v.join(locale === "ar" ? "، " : ", ") : v;
    if (typeof vars["status"] === "string") vars["status"] = (t.rec.statuses as Record<string, string>)[vars["status"]] ?? vars["status"];
    if (a.kind === "interview_soon" && typeof vars["state"] === "string") vars["state"] = t.intv.states[vars["state"]] ?? vars["state"];
    return f(template, vars);
  };

  const snooze = async (key: string) => { try { await api("/api/v1/agent/alerts/snooze", { method: "POST", body: { key, days: 7 } }); await load(); } catch (e) { setError(errorMessage(t, e)); } };
  const decide = async (id: string, what: "approve" | "reject") => {
    try { await api(`/api/v1/agent/actions/${id}/${what}`, { method: "POST" }); setNotice(what === "approve" ? t.alerts.approved : t.alerts.rejected); await load(); }
    catch (e) { setError(errorMessage(t, e)); await load(); }
  };
  const ask = async () => {
    if (question.trim().length < 2) return;
    setAsking(true); setAnswer(null);
    try { setAnswer(await api<Ask>("/api/v1/agent/ask", { method: "POST", body: { question: question.trim() } })); setError(null); }
    catch (e) { setError(errorMessage(t, e)); } finally { setAsking(false); }
  };

  const renderAnswer = (a: Ask) => {
    if (!a.understood) return <p className="text-sm text-slate-700">{t.alerts.notUnderstood}</p>;
    const d = a.data;
    let lines: string[] = [];
    if (a.tool === "list_alerts") lines = d.items.map((x: any) => `${t.alerts.kinds[x.kind] ?? x.kind} · ${x.subject}`);
    else if (a.tool === "list_visa_waiting") lines = d.items.map((x: any) => f(t.alerts.visaDays, { fileNo: x.fileNo, position: x.position, days: x.daysWaiting }));
    else if (a.tool === "list_missing_documents") lines = d.items.map((x: any) => `${x.fileNo} (${x.service}): ${x.missing.join(", ")}`);
    else if (a.tool === "list_open_jobs") lines = d.items.map((x: any) => f(t.alerts.jobLine, { title: x.title, country: x.country, places: x.places }));
    else if (a.tool === "whoami") lines = [`${d.actingAs} · ${d.email}`];
    else if (a.tool === "get_finance_summary") {
      if (!d.visible) lines = [t.alerts.financeHidden];
      else {
        const row = (label: string, m: { currency: string; amount: string }[]) => m.length ? `${label}: ${m.map((x) => `${x.amount} ${x.currency}`).join(" · ")}` : null;
        lines = [row(t.dashx.fin.collectedToday, d.collected.today), row(t.dashx.fin.owedToUs, d.owedToUs), row(t.dashx.fin.owedByUs, d.owedByUs), row(t.dashx.fin.overdueToUs, d.overdueToUs), row(t.dashx.fin.overdueByUs, d.overdueByUs)].filter((x): x is string => !!x);
      }
    }
    return (
      <div data-testid="ask-answer" className="space-y-2">
        <p className="text-xs text-slate-600">{f(t.alerts.answerFrom, { tool: t.alerts.toolLabels[a.tool ?? ""] ?? a.tool ?? "" })}</p>
        {lines.length === 0 ? <p className="text-sm text-slate-700">{t.alerts.empty}</p> : <ul className="list-disc space-y-1 ps-5 text-sm text-slate-800">{lines.slice(0, 30).map((l, i) => <li key={i}>{l}</li>)}</ul>}
      </div>
    );
  };

  return (
    <div className="space-y-5">
      <div><h1 className="text-2xl font-semibold text-navy-900">{t.alerts.title}</h1><p className="mt-1 max-w-3xl text-sm text-slate-600">{t.alerts.subtitle}</p></div>
      {error && <Alert tone="danger">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}

      {proposals.length > 0 && (
        <Card className="space-y-3 p-4" data-testid="proposals">
          <div><h2 className="text-base font-semibold text-navy-900">{t.alerts.proposals}</h2><p className="text-sm text-slate-600">{t.alerts.proposalsHint}</p></div>
          <ul className="divide-y divide-slate-200">
            {proposals.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-3 py-2 text-sm" data-testid="proposal-row">
                <span className="min-w-0 flex-1 text-slate-900">{p.summary}</span>
                <span className="text-xs text-slate-600">{f(t.alerts.expires, { when: date(p.expiresAt) })}</span>
                <Button size="sm" onClick={() => decide(p.id, "approve")}>{t.alerts.approve}</Button>
                <Button size="sm" variant="secondary" onClick={() => decide(p.id, "reject")}>{t.alerts.reject}</Button>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card className="space-y-3 p-4">
        <div>
          <h2 className="text-base font-semibold text-navy-900"><label htmlFor="ask-q">{t.alerts.ask}</label></h2>
          <p className="text-sm text-slate-600">{t.alerts.askHint}</p>
        </div>
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void ask(); }}>
          <div className="min-w-64 flex-1"><Input id="ask-q" value={question} onChange={(e) => setQuestion(e.target.value)} placeholder={t.alerts.askPlaceholder} maxLength={300} autoComplete="off" /></div>
          <Button type="submit" loading={asking} disabled={question.trim().length < 2}>{t.alerts.askButton}</Button>
        </form>
        <p className="text-xs text-slate-600">{t.alerts.provider}</p>
        {answer && renderAnswer(answer)}
      </Card>

      <div className="flex flex-wrap items-end gap-3">
        <div className="w-56"><Field label={t.alerts.filterKind} htmlFor="alert-kind"><Select id="alert-kind" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">{t.alerts.allKinds}</option>{Object.entries(t.alerts.kinds).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field></div>
        <div className="w-56"><Field label={t.alerts.filterPriority} htmlFor="alert-priority"><Select id="alert-priority" value={priority} onChange={(e) => setPriority(e.target.value)}>
          <option value="">{t.alerts.allPriorities}</option>{Object.entries(t.alerts.priority).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field></div>
        <div className="flex flex-wrap gap-2" role="group" aria-label={t.alerts.count.replace("{n}", String(counts.high + counts.medium + counts.low))}>
          {(["high", "medium", "low"] as const).map((p) => <StatusChip key={p} tone={TONE[p]}>{t.alerts.priority[p]}: {counts[p]}</StatusChip>)}
        </div>
        {snoozedCount > 0 && <label className="flex min-h-11 items-center gap-2 text-sm text-slate-700"><input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} className="size-4" />{f(t.alerts.showHidden, { n: snoozedCount })}</label>}
      </div>

      {items === null ? <Skeleton className="h-24" /> : items.length === 0 && !error ? <Card><EmptyState title={t.alerts.none} /></Card> : (
        <Card>
          <ul className="divide-y divide-slate-200" data-testid="alert-list">
            {items.map((a) => (
              <li key={a.key} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-sm" data-testid="alert-row" data-kind={a.kind} data-priority={a.priority}>
                <StatusChip tone={TONE[a.priority]}>{t.alerts.priority[a.priority]}</StatusChip>
                <span className="text-xs font-medium text-slate-600">{t.alerts.kinds[a.kind] ?? a.kind}</span>
                <span className="min-w-0 flex-1 text-slate-900">{sentence(a)}</span>
                {a.snoozed ? <StatusChip tone="neutral">{t.alerts.snoozed}</StatusChip> : <Button size="sm" variant="secondary" onClick={() => snooze(a.key)}>{t.alerts.snooze}</Button>}
                <Link href={a.href} className="text-navy-900 underline underline-offset-2">{t.alerts.open}</Link>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
