"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Card, EmptyState, Select, Skeleton } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { RequestCard } from "@/components/employer-requests-panel";
import type { EmployerRequest } from "@/lib/employer-requests";

/** The office's view of employer requests; "waiting for a decision" first (blueprint §09, T19). */
export default function RequestsPage() {
  const { t, f } = useI18n();
  const [filter, setFilter] = useState("open");
  const [items, setItems] = useState<EmployerRequest[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const my = ++seq.current;
    setError(null);
    try {
      const r = await api<{ items: EmployerRequest[]; total: number }>(`/api/v1/employer-requests?limit=100${filter === "all" ? "" : `&state=${filter}`}`);
      if (my === seq.current) { setItems(r.items); setTotal(r.total); }
    } catch (e) { if (my === seq.current) { setError(errorMessage(t, e)); setItems(null); } }
  }, [filter, t]);
  useEffect(() => { setItems(null); void load(); }, [load]);

  return (
    <div className="space-y-4">
      <div><h1 className="text-2xl font-semibold text-navy-900">{t.req.page}</h1><p className="mt-1 max-w-3xl text-sm text-slate-600">{t.req.pageSubtitle}</p></div>
      <Card className="flex flex-wrap items-center justify-between gap-3 p-3 sm:p-4">
        <Select aria-label={t.req.page} value={filter} onChange={(e) => setFilter(e.target.value)} className="sm:w-64">
          {Object.entries(t.req.filters).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </Select>
        {items && <p className="text-sm text-slate-600" aria-live="polite">{f(t.common.showing, { n: items.length, total })}</p>}
      </Card>
      {error && <Alert tone="danger">{error}</Alert>}
      {!items && !error ? (
        <div className="space-y-3" role="status" aria-label={t.common.loading}>{[0, 1].map((i) => <Skeleton key={i} className="h-28" />)}</div>
      ) : items && items.length === 0 ? (
        <Card><EmptyState title={t.req.empty} /></Card>
      ) : items && (
        <Card className="p-4"><ul className="space-y-3">{items.map((r) => <RequestCard key={r.id} r={r} showCandidate onChanged={() => void load()} />)}</ul></Card>
      )}
    </div>
  );
}
