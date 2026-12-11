"use client";
import Link from "next/link";
import { useCallback, useEffect, useId, useState } from "react";
import { Alert, Button, Card, EmptyState, Field, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage } from "@/lib/errors";
import { day } from "@/lib/prices";
import type { CandidateShare } from "@/lib/shares";

type Entity = { id: string; name: string };
const TONE = { active: "success", expired: "neutral", revoked: "danger" } as const;

/** Links sent to employers: who got which candidates, until when, how often it was opened; revoke at any time. */
export default function SharesPage() {
  const { t, locale } = useI18n();
  const uid = useId();
  const [entities, setEntities] = useState<Entity[]>([]);
  const [entityId, setEntityId] = useState("");
  const [items, setItems] = useState<CandidateShare[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ items: Entity[] }>("/api/v1/reference/entities").then((e) => { setEntities(e.items); setEntityId((x) => x || e.items[0]?.id || ""); })
      .catch((err) => setError(errorMessage(t, err)));
  }, [t]);
  const load = useCallback(async () => {
    if (!entityId) return;
    try { setItems((await api<{ items: CandidateShare[] }>(`/api/v1/candidate-shares?legalEntityId=${entityId}`)).items); }
    catch (e) { setError(errorMessage(t, e)); setItems([]); }
  }, [entityId, t]);
  useEffect(() => { void load(); }, [load]);

  async function revoke(id: string) {
    setBusy(id); setError(null);
    try { await api(`/api/v1/candidate-shares/${id}/revoke`, { method: "POST", body: {} }); await load(); }
    catch (e) { setError(errorMessage(t, e)); } finally { setBusy(null); }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <header>
        <h1 className="text-2xl font-semibold text-navy-900">{t.sh.title}</h1>
        <p className="mt-1 max-w-2xl text-sm text-slate-700">{t.sh.intro}</p>
      </header>
      {error && <Alert tone="danger">{error}</Alert>}
      {entities.length > 1 && (
        <Field label={t.ag.entity} htmlFor={`${uid}-e`}><Select id={`${uid}-e`} value={entityId} onChange={(e) => setEntityId(e.target.value)}>{entities.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select></Field>
      )}
      {items === null && !error ? <Skeleton className="h-24" /> : !items || items.length === 0 ? (
        <EmptyState title={t.sh.emptyTitle} body={t.sh.emptyBody} />
      ) : (
        <Card className="p-0">
          <ul className="divide-y divide-slate-100">
            {items.map((s) => (
              <li key={s.id} className="space-y-1 px-4 py-3" data-testid="share-row" data-state={s.state}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-semibold text-navy-900"><bdi>{s.employer.name}</bdi></p>
                  <div className="flex items-center gap-2">
                    <StatusChip tone={TONE[s.state]}>{t.sh.states[s.state]}</StatusChip>
                    <StatusChip tone={s.hideContacts ? "info" : "attention"}>{s.hideContacts ? t.sh.hidden : t.sh.shown}</StatusChip>
                  </div>
                </div>
                <p className="text-sm text-slate-800">
                  {s.candidates.map((c, i) => <span key={c.id}>{i > 0 && ", "}<Link href={`/candidates/${c.id}`} className="underline"><bdi>{c.name}</bdi></Link></span>)}
                </p>
                {s.note && <p className="text-sm text-slate-700"><bdi>{s.note}</bdi></p>}
                <p className="text-xs text-slate-600" data-testid="share-meta">
                  {fmt(t.sh.meta, { name: s.createdByName ?? "—", date: day(s.createdAt.slice(0, 10), locale), until: day(s.expiresAt.slice(0, 10), locale) })}
                  {" · "}{s.views === 0 ? t.sh.notOpened : fmt(t.sh.opened, { n: String(s.views), date: day((s.lastViewedAt ?? s.createdAt).slice(0, 10), locale) })}
                </p>
                {s.state === "active" && <Button variant="ghost" loading={busy === s.id} onClick={() => void revoke(s.id)} data-testid="share-revoke">{t.sh.revoke}</Button>}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
