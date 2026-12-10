"use client";
import { useCallback, useEffect, useState } from "react";
import { Alert, Button, Card, Skeleton } from "@globe-bridge/ui";
import { Plus } from "lucide-react";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import type { CalendarEvent } from "@/lib/calendar";
import { EventForm, EventItem } from "@/components/events";

/** Appointments of one candidate. The same events appear on the calendar page; editing either edits the same row. */
export function CandidateEvents({ candidateId, canEdit }: { candidateId: string; canEdit: boolean }) {
  const { t } = useI18n();
  const [items, setItems] = useState<CalendarEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [ok, setOk] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setItems((await api<{ items: CalendarEvent[] }>(`/api/v1/candidates/${candidateId}/events`)).items); setError(null); }
    catch (e) { setError(errorMessage(t, e)); setItems([]); }
  }, [candidateId, t]);
  useEffect(() => { void load(); }, [load]);

  return (
    <Card className="p-4 sm:p-6">
      <section aria-labelledby="events-title" data-testid="candidate-events" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="events-title" className="text-lg font-semibold text-navy-900">{t.cal.cardTitle}</h2>
          {canEdit && !adding && <Button variant="secondary" onClick={() => { setAdding(true); setOk(null); }}><Plus className="size-4" aria-hidden />{t.cal.addEvent}</Button>}
        </div>
        {error && <Alert tone="danger">{error}</Alert>}
        {ok && <Alert tone="success">{ok}</Alert>}
        {adding && <EventForm candidateId={candidateId} onCancel={() => setAdding(false)} onSaved={async () => { setAdding(false); setOk(t.cal.saved); await load(); }} />}
        {items === null ? <div role="status" aria-label={t.common.loading}><Skeleton className="h-16" /></div>
          : items.length === 0 ? <p className="text-sm text-slate-500">{t.cal.noEvents}</p>
          : (
            <ul className="divide-y divide-slate-100">
              {items.map((e) => <li key={e.id} className="py-3"><EventItem event={e} onChanged={async () => { setOk(t.cal.saved); await load(); }} /></li>)}
            </ul>
          )}
      </section>
    </Card>
  );
}
