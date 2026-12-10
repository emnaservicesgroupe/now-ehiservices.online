"use client";
import { useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { Alert, Button, Field, Input, Select, StatusChip } from "@globe-bridge/ui";
import { Bell, CalendarClock, MapPin } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { EVENT_KINDS, REMINDER_CHOICES, TZ, isoToLocal, localToIso, type CalendarEvent, type EventKind } from "@/lib/calendar";

type Draft = { title: string; kind: EventKind; start: string; end: string; location: string; notes: string; reminders: number[] };
const toDraft = (e?: CalendarEvent, start?: string): Draft => e
  ? { title: e.title, kind: e.kind, start: isoToLocal(e.startsAt), end: e.endsAt ? isoToLocal(e.endsAt) : "", location: e.location ?? "", notes: e.notes ?? "", reminders: e.reminderOffsets }
  : { title: "", kind: "appointment", start: start ?? "", end: "", location: "", notes: "", reminders: [1440, 60] };

/**
 * Create or edit ONE event. The candidate card and the calendar page both use this form on the same API row,
 * so a reschedule from either place is the same change (and the database moves the same reminders).
 */
export function EventForm({ event, candidateId, defaultStart, onSaved, onCancel }: {
  event?: CalendarEvent; candidateId?: string; defaultStart?: string; onSaved: (e: CalendarEvent) => void; onCancel: () => void;
}) {
  const { t, f } = useI18n();
  const [d, setD] = useState<Draft>(() => toDraft(event, defaultStart));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const key = useRef(crypto.randomUUID()); // one key per open form: a double click never creates two events
  const id = event?.id ?? "new";

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    const local: Record<string, string> = {};
    if (d.title.trim().length < 2) local.title = t.cal.titleRequired;
    if (!d.start) local.startsAt = t.cal.startRequired;
    if (d.end && d.start && d.end < d.start) local.endsAt = t.cal.endAfterStart;
    setErrs(local);
    if (Object.keys(local).length) return;
    setBusy(true); setError(null);
    const body = {
      title: d.title.trim(), kind: d.kind, startsAt: localToIso(d.start), timeZone: TZ, reminderOffsets: d.reminders,
      ...(event ? { endsAt: d.end ? localToIso(d.end) : null, location: d.location.trim() || null, notes: d.notes.trim() || null }
        : { ...(d.end ? { endsAt: localToIso(d.end) } : {}), ...(d.location.trim() ? { location: d.location.trim() } : {}), ...(d.notes.trim() ? { notes: d.notes.trim() } : {}) }),
    };
    try {
      const saved = event
        ? await api<CalendarEvent>(`/api/v1/calendar/events/${event.id}`, { method: "PATCH", body: { version: event.version, ...body } })
        : await api<CalendarEvent>("/api/v1/calendar/events", { method: "POST", idempotencyKey: key.current, body: { ...body, ...(candidateId ? { candidateId } : {}) } });
      onSaved(saved);
    } catch (e) {
      setError(errorMessage(t, e)); setErrs(fieldErrors(e));
    } finally { setBusy(false); }
  }
  const toggle = (m: number) => setD((x) => ({
    ...x, reminders: x.reminders.includes(m) ? x.reminders.filter((r) => r !== m) : x.reminders.length >= 3 ? x.reminders : [...x.reminders, m].sort((a, b) => b - a),
  }));

  return (
    <form onSubmit={submit} noValidate className="space-y-3 rounded-md border border-slate-200 bg-slate-50 p-3" data-testid="event-form">
      {error && <Alert tone="danger">{error}</Alert>}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t.cal.eventTitle} htmlFor={`ev-title-${id}`} error={errs.title}>
          <Input id={`ev-title-${id}`} value={d.title} maxLength={160} required onChange={(e) => setD({ ...d, title: e.target.value })} />
        </Field>
        <Field label={t.cal.kind} htmlFor={`ev-kind-${id}`}>
          <Select id={`ev-kind-${id}`} value={d.kind} onChange={(e) => setD({ ...d, kind: e.target.value as EventKind })}>
            {EVENT_KINDS.map((k) => <option key={k} value={k}>{t.cal.kinds[k]}</option>)}
          </Select>
        </Field>
        <Field label={t.cal.start} htmlFor={`ev-start-${id}`} error={errs.startsAt} hint={t.cal.tzHint}>
          <Input id={`ev-start-${id}`} type="datetime-local" value={d.start} required onChange={(e) => setD({ ...d, start: e.target.value })} />
        </Field>
        <Field label={t.cal.end} htmlFor={`ev-end-${id}`} error={errs.endsAt}>
          <Input id={`ev-end-${id}`} type="datetime-local" value={d.end} onChange={(e) => setD({ ...d, end: e.target.value })} />
        </Field>
        <Field label={t.cal.location} htmlFor={`ev-loc-${id}`}>
          <Input id={`ev-loc-${id}`} value={d.location} maxLength={200} onChange={(e) => setD({ ...d, location: e.target.value })} />
        </Field>
        <Field label={t.cal.notes} htmlFor={`ev-notes-${id}`}>
          <Input id={`ev-notes-${id}`} value={d.notes} maxLength={1000} onChange={(e) => setD({ ...d, notes: e.target.value })} />
        </Field>
      </div>
      <fieldset>
        <legend className="mb-1 text-sm font-medium text-slate-800">{t.cal.remind}</legend>
        <div className="flex flex-wrap gap-2">
          {REMINDER_CHOICES.map((m) => (
            <label key={m} className="inline-flex min-h-11 items-center gap-2 rounded-md border border-slate-200 bg-white px-3 text-sm">
              <input type="checkbox" checked={d.reminders.includes(m)} onChange={() => toggle(m)} disabled={!d.reminders.includes(m) && d.reminders.length >= 3} />
              {f(t.cal.before, { t: offsetLabel(t, m) })}
            </label>
          ))}
        </div>
        <p className="mt-1 text-xs text-slate-500">{t.cal.remindHint}</p>
      </fieldset>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>{t.common.cancel}</Button>
        <Button type="submit" loading={busy}>{event ? t.cal.saveEvent : t.cal.addEvent}</Button>
      </div>
    </form>
  );
}

export function offsetLabel(t: ReturnType<typeof useI18n>["t"], m: number) {
  if (m % 1440 === 0) return m === 1440 ? t.cal.oneDay : t.cal.days.replace("{n}", String(m / 1440));
  if (m % 60 === 0) return m === 60 ? t.cal.oneHour : t.cal.hours.replace("{n}", String(m / 60));
  return t.cal.minutes.replace("{n}", String(m));
}

const KIND_TONE: Record<EventKind, "info" | "warning" | "success" | "neutral" | "danger"> = {
  interview: "info", appointment: "neutral", document_deadline: "warning", visa: "success", other: "neutral",
};

/** One event, with the actions the API allows: edit (reschedule), done, cancel with a reason, put back. */
export function EventItem({ event, showCandidate, onChanged }: { event: CalendarEvent; showCandidate?: boolean; onChanged: (e: CalendarEvent) => void }) {
  const { t, f, locale } = useI18n();
  const [mode, setMode] = useState<"view" | "edit" | "cancel">("view");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const time = (iso: string) => new Intl.DateTimeFormat(locale === "ar" ? "ar-u-nu-latn" : "en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: TZ }).format(new Date(iso));

  async function setStatus(status: "scheduled" | "done" | "cancelled") {
    if (status === "cancelled" && reason.trim().length < 2) { setError(t.cal.reasonRequired); return; }
    setBusy(true); setError(null);
    try {
      const e = await api<CalendarEvent>(`/api/v1/calendar/events/${event.id}`, {
        method: "PATCH", body: { version: event.version, status, ...(status === "cancelled" ? { cancelReason: reason.trim() } : {}) },
      });
      setMode("view"); setReason(""); onChanged(e);
    } catch (e) {
      setError(errorMessage(t, e));
      if (e instanceof ApiError && e.code === "conflict.version") setError(`${errorMessage(t, e)}`);
    } finally { setBusy(false); }
  }

  if (mode === "edit") return <EventForm event={event} onSaved={(e) => { setMode("view"); onChanged(e); }} onCancel={() => setMode("view")} />;
  const pending = event.reminders.filter((r) => r.state === "pending");
  return (
    <div className="space-y-2" data-testid="event-item">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <p className={`font-medium text-navy-900 ${event.status === "cancelled" ? "line-through" : ""}`}>{event.title}</p>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-slate-600">
            <span className="inline-flex items-center gap-1"><CalendarClock className="size-4" aria-hidden /><span className="ltr-iso">{time(event.startsAt)}</span></span>
            {event.location && <span className="inline-flex items-center gap-1"><MapPin className="size-4" aria-hidden />{event.location}</span>}
          </p>
          {showCandidate && event.candidate && (
            event.candidate.name
              ? <Link href={`/candidates/${event.candidate.id}`} className="text-sm font-medium text-navy-900 underline-offset-2 hover:underline">{event.candidate.name} · <span className="font-mono text-xs">{event.candidate.fileNo}</span></Link>
              : <p className="text-sm text-slate-500">{t.cal.hiddenCandidate}</p>
          )}
          <p className="text-xs text-slate-500">{f(t.cal.assigned, { name: event.assignee.name ?? "—" })}</p>
          {event.status === "scheduled" && pending.length > 0 && (
            <p className="inline-flex items-center gap-1 text-xs text-slate-500"><Bell className="size-3.5" aria-hidden />
              {pending.map((r) => offsetLabel(t, r.offsetMinutes)).join(" · ")}</p>
          )}
          {event.status === "cancelled" && event.cancelReason && <p className="text-sm text-slate-600">{f(t.cal.cancelledBecause, { reason: event.cancelReason })}</p>}
          {event.notes && <p className="text-sm text-slate-600">{event.notes}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusChip tone={KIND_TONE[event.kind]}>{t.cal.kinds[event.kind]}</StatusChip>
          {event.status !== "scheduled" && <StatusChip tone={event.status === "done" ? "success" : "danger"}>{t.cal.statuses[event.status]}</StatusChip>}
        </div>
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {mode === "cancel" ? (
        <div className="flex flex-wrap items-end gap-2">
          <Field label={t.cal.cancelReason} htmlFor={`ev-reason-${event.id}`}>
            <Input id={`ev-reason-${event.id}`} value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <Button variant="danger" loading={busy} onClick={() => setStatus("cancelled")}>{t.cal.confirmCancel}</Button>
          <Button variant="ghost" onClick={() => { setMode("view"); setError(null); }}>{t.common.cancel}</Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {event.status === "scheduled" && (
            <>
              <Button variant="secondary" onClick={() => setMode("edit")}>{t.cal.reschedule}</Button>
              <Button variant="ghost" loading={busy} onClick={() => setStatus("done")}>{t.cal.markDone}</Button>
              <Button variant="ghost" onClick={() => setMode("cancel")}>{t.cal.cancelEvent}</Button>
            </>
          )}
          {event.status !== "scheduled" && <Button variant="ghost" loading={busy} onClick={() => setStatus("scheduled")}>{t.cal.putBack}</Button>}
        </div>
      )}
    </div>
  );
}
