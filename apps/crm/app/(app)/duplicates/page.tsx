"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Alert, Button, Card, EmptyState, Input, Skeleton, StatusChip } from "@globe-bridge/ui";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import type { DuplicateSignal } from "@/components/duplicates-notice";

type State = "open" | "same_person" | "not_duplicate";
type Side = { id: string; fileNo: string; givenNames: string; familyName: string; dateOfBirth: string | null; nationality: string | null; createdBy: string | null; createdAt: string } | null;
type Review = {
  id: string; state: State; signals: DuplicateSignal[]; decidedBy: string | null; decidedAt: string | null; note: string | null;
  createdAt: string; updatedAt: string; version: number; a: Side; b: Side;
};
const STATES: readonly State[] = ["open", "same_person", "not_duplicate"];

/** The duplicate review queue (BR-02): reviewers see both candidates of each pair and decide. Nothing is merged here. */
export default function DuplicatesPage() {
  const { t, f, locale } = useI18n();
  const { can } = useAuth();
  const [state, setState] = useState<State>("open");
  const [items, setItems] = useState<Review[] | null>(null);
  const [counts, setCounts] = useState<Record<State, number>>({ open: 0, same_person: 0, not_duplicate: 0 });
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});

  const load = useCallback(async (s: State) => {
    setError(null);
    try {
      const r = await api<{ items: Review[]; counts: Record<State, number> }>(`/api/v1/duplicate-reviews?state=${s}`);
      setItems(r.items); setCounts(r.counts);
    } catch (e) { setError(errorMessage(t, e)); setItems([]); }
  }, [t]);
  useEffect(() => { setItems(null); void load(state); }, [load, state]);

  async function decide(r: Review, next: State) {
    setBusy(r.id); setOk(null); setError(null);
    try {
      await api(`/api/v1/duplicate-reviews/${r.id}`, { method: "PATCH", body: { version: r.version, state: next, ...(notes[r.id] ? { note: notes[r.id] } : {}) } });
      setOk(t.dup.decided);
      await load(state);
    } catch (e) {
      setError(errorMessage(t, e));
      if (e instanceof ApiError && e.code === "conflict.version") await load(state);
    } finally { setBusy(null); }
  }

  if (!can("duplicate:review")) return <Alert tone="danger">{t.errors["auth.forbidden"] ?? t.errors.generic}</Alert>;
  const date = (d: string) => new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(d));

  const SideView = ({ s }: { s: Side }) => s ? (
    <div className="min-w-0 space-y-1">
      <Link href={`/candidates/${s.id}`} className="block truncate font-medium text-navy-900 underline-offset-2 hover:underline">{s.givenNames} {s.familyName}</Link>
      <p className="font-mono text-xs text-slate-500">{s.fileNo}</p>
      <p className="text-sm text-slate-600">
        {s.dateOfBirth ? date(s.dateOfBirth) : t.dup.noDob}{s.nationality ? ` · ${s.nationality}` : ""}
      </p>
      <p className="text-xs text-slate-500">{f(t.dup.createdBy, { name: s.createdBy ?? "—", date: date(s.createdAt) })}</p>
    </div>
  ) : <p className="text-sm text-slate-500">{t.dup.archived}</p>;

  return (
    <div className="space-y-4">
      <div><h1 className="text-2xl font-semibold text-navy-900">{t.dup.queueTitle}</h1><p className="mt-1 text-sm text-slate-600">{t.dup.queueSubtitle}</p></div>
      <div role="tablist" aria-label={t.dup.queueTitle} className="flex flex-wrap gap-2">
        {STATES.map((s) => (
          <Button key={s} role="tab" aria-selected={state === s} variant={state === s ? "primary" : "secondary"} onClick={() => setState(s)}>
            {t.dup.states[s]} ({counts[s]})
          </Button>
        ))}
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {ok && <Alert tone="success">{ok}</Alert>}
      {items === null ? (
        <div role="status" aria-label={t.common.loading} className="space-y-3">{[0, 1].map((i) => <Skeleton key={i} className="h-32" />)}</div>
      ) : items.length === 0 ? (
        <EmptyState title={t.dup.empty} body={t.dup.emptyBody} />
      ) : (
        <ul className="space-y-3">
          {items.map((r) => (
            <li key={r.id} data-testid="duplicate-review">
              <Card className="p-4 sm:p-6">
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-slate-700">{t.dup.matchedOn}</span>
                    {r.signals.map((s) => <StatusChip key={s} tone="warning">{t.dup.signals[s]}</StatusChip>)}
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2"><SideView s={r.a} /><SideView s={r.b} /></div>
                  {r.state !== "open" && (
                    <p className="text-sm text-slate-600">{f(t.dup.decidedLine, { state: t.dup.states[r.state] ?? r.state, name: r.decidedBy ?? "—", date: r.decidedAt ? date(r.decidedAt) : "" })}{r.note ? ` — ${r.note}` : ""}</p>
                  )}
                  <div className="flex flex-wrap items-end gap-2">
                    {r.state === "open" && (
                      <>
                        <label className="min-w-48 flex-1 text-sm text-slate-700">
                          <span className="mb-1 block">{t.dup.noteLabel}</span>
                          <Input value={notes[r.id] ?? ""} maxLength={500} onChange={(e) => setNotes({ ...notes, [r.id]: e.target.value })} />
                        </label>
                        <Button variant="secondary" loading={busy === r.id} onClick={() => decide(r, "not_duplicate")}>{t.dup.notDuplicate}</Button>
                        <Button loading={busy === r.id} onClick={() => decide(r, "same_person")}>{t.dup.samePerson}</Button>
                      </>
                    )}
                    {r.state !== "open" && <Button variant="ghost" loading={busy === r.id} onClick={() => decide(r, "open")}>{t.dup.reopen}</Button>}
                  </div>
                </div>
              </Card>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-slate-500">{t.dup.mergeLater}</p>
    </div>
  );
}
