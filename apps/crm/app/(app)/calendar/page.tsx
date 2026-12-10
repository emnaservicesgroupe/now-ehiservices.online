"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Button, Card, Skeleton } from "@globe-bridge/ui";
import { Bell, ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { TZ, dayKey, localToIso, weekOf, type CalendarEvent, type DueReminder } from "@/lib/calendar";
import { EventForm, EventItem, offsetLabel } from "@/components/events";

/** The calendar: one week (Monday to Sunday, Europe/Tirane) of every event the user may see, plus reminders due now. */
export default function CalendarPage() {
  const { t, f, locale } = useI18n();
  const [anchor, setAnchor] = useState(() => new Date().toISOString());
  const week = useMemo(() => weekOf(anchor), [anchor]);
  const [mine, setMine] = useState(false);
  const [items, setItems] = useState<CalendarEvent[] | null>(null);
  const [due, setDue] = useState<DueReminder[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const q = new URLSearchParams({ from: week.from, to: week.to, mine: String(mine) });
      const [ev, rem] = await Promise.all([
        api<{ items: CalendarEvent[] }>(`/api/v1/calendar/events?${q}`),
        api<{ items: DueReminder[] }>("/api/v1/calendar/reminders/due"),
      ]);
      setItems(ev.items); setDue(rem.items);
    } catch (e) { setError(errorMessage(t, e)); setItems([]); }
  }, [week, mine, t]);
  useEffect(() => { setItems(null); void load(); }, [load]);

  const dayName = (key: string) => new Intl.DateTimeFormat(locale === "ar" ? "ar-u-nu-latn" : "en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: TZ })
    .format(new Date(localToIso(`${key}T12:00`)));
  const time = (iso: string) => new Intl.DateTimeFormat(locale === "ar" ? "ar-u-nu-latn" : "en-GB", { timeStyle: "short", timeZone: TZ }).format(new Date(iso));
  const shift = (days: number) => setAnchor(new Date(new Date(week.from).getTime() + days * 86_400_000 + 12 * 3_600_000).toISOString());
  const today = dayKey(new Date().toISOString());

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold text-navy-900">{t.cal.title}</h1><p className="mt-1 text-sm text-slate-600">{t.cal.subtitle}</p></div>
        {!adding && <Button onClick={() => { setAdding(true); setOk(null); }}><Plus className="size-4" aria-hidden />{t.cal.addEvent}</Button>}
      </div>

      {due.length > 0 && (
        <Alert tone="warning" title={t.cal.dueTitle}>
          <ul className="mt-1 space-y-1" data-testid="due-reminders">
            {due.map((r) => <li key={r.event.id}>{f(t.cal.dueLine, { title: r.event.title, time: time(r.event.startsAt), before: offsetLabel(t, r.offsetMinutes) })}</li>)}
          </ul>
        </Alert>
      )}
      {error && <Alert tone="danger">{error}</Alert>}
      {ok && <Alert tone="success">{ok}</Alert>}
      {adding && <EventForm defaultStart={`${today}T09:00`} onCancel={() => setAdding(false)} onSaved={async () => { setAdding(false); setOk(t.cal.saved); await load(); }} />}

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" aria-label={t.cal.prevWeek} onClick={() => shift(-7)}><ChevronLeft className="size-4 rtl:-scale-x-100" aria-hidden /></Button>
        <Button variant="secondary" onClick={() => setAnchor(new Date().toISOString())}>{t.cal.thisWeek}</Button>
        <Button variant="secondary" aria-label={t.cal.nextWeek} onClick={() => shift(7)}><ChevronRight className="size-4 rtl:-scale-x-100" aria-hidden /></Button>
        <p className="text-sm font-medium text-slate-700" data-testid="week-label">{f(t.cal.weekOf, { from: dayName(week.days[0]!), to: dayName(week.days[6]!) })}</p>
        <label className="ms-auto inline-flex min-h-11 items-center gap-2 text-sm text-slate-700">
          <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />{t.cal.onlyMine}
        </label>
      </div>
      <p className="inline-flex items-center gap-1 text-xs text-slate-500"><Bell className="size-3.5" aria-hidden />{t.cal.tzNote}</p>

      {items === null ? (
        <div role="status" aria-label={t.common.loading} className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-20" />)}</div>
      ) : (
        <ol className="space-y-3">
          {week.days.map((key) => {
            const list = items.filter((e) => dayKey(e.startsAt) === key);
            return (
              <li key={key}>
                <Card className="p-4 sm:p-6" data-testid="calendar-day">
                  <h2 className={`text-sm font-semibold ${key === today ? "text-brand-700" : "text-navy-900"}`}>
                    {dayName(key)}{key === today ? ` · ${t.cal.today}` : ""}
                  </h2>
                  {list.length === 0 ? <p className="mt-1 text-sm text-slate-500">{t.cal.free}</p> : (
                    <ul className="mt-2 divide-y divide-slate-100">
                      {list.map((e) => <li key={e.id} className="py-3"><EventItem event={e} showCandidate onChanged={async () => { setOk(t.cal.saved); await load(); }} /></li>)}
                    </ul>
                  )}
                </Card>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
