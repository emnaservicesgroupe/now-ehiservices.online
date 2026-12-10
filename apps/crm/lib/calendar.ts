export const EVENT_KINDS = ["interview", "appointment", "document_deadline", "visa", "other"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
export type EventStatus = "scheduled" | "done" | "cancelled";
export type CalendarEvent = {
  id: string; kind: EventKind; title: string; startsAt: string; endsAt: string | null; timeZone: string;
  location: string | null; notes: string | null; status: EventStatus; cancelReason: string | null; reminderOffsets: number[];
  candidate: { id: string; fileNo: string | null; name: string | null } | null; applicationId: string | null;
  assignee: { id: string; name: string | null }; createdBy: string | null;
  reminders: { offsetMinutes: number; dueAt: string; state: "pending" | "sent" }[];
  createdAt: string; updatedAt: string; version: number;
};
export type DueReminder = { offsetMinutes: number; dueAt: string; event: CalendarEvent };

/** Working time zone of the agency (docs/03): times are entered and shown in Europe/Tirane. */
export const TZ = "Europe/Tirane";

const parts = (d: Date, tz = TZ) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return { y: +p.year!, m: +p.month!, d: +p.day!, h: +p.hour!, min: +p.minute! };
};
const offsetMs = (utc: number, tz = TZ) => {
  const p = parts(new Date(utc), tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) - Math.floor(utc / 60_000) * 60_000;
};

/** "2026-12-10T09:30" typed for Tirana → ISO instant (DST-safe: checked twice). */
export function localToIso(local: string, tz = TZ): string {
  const [date, time = "00:00"] = local.split("T");
  const [y, m, d] = date!.split("-").map(Number);
  const [h, min] = time.split(":").map(Number);
  const wall = Date.UTC(y!, m! - 1, d!, h!, min!);
  let utc = wall - offsetMs(wall, tz);
  utc = wall - offsetMs(utc, tz);
  return new Date(utc).toISOString();
}
/** ISO instant → "YYYY-MM-DDTHH:mm" in Tirana, for a datetime-local input. */
export function isoToLocal(iso: string, tz = TZ): string {
  const p = parts(new Date(iso), tz);
  const z = (n: number) => String(n).padStart(2, "0");
  return `${p.y}-${z(p.m)}-${z(p.d)}T${z(p.h)}:${z(p.min)}`;
}
/** Day key "YYYY-MM-DD" of an instant in Tirana. */
export const dayKey = (iso: string, tz = TZ) => isoToLocal(iso, tz).slice(0, 10);

/** Monday 00:00 (Tirana) of the week containing `iso`, and the 7 day keys. Weeks run Monday to Sunday. */
export function weekOf(iso: string, tz = TZ) {
  const key = dayKey(iso, tz);
  const [y, m, d] = key.split("-").map(Number);
  const noon = new Date(Date.UTC(y!, m! - 1, d!, 12));
  const dow = (noon.getUTCDay() + 6) % 7; // Monday = 0
  const days = Array.from({ length: 7 }, (_, i) => new Date(noon.getTime() + (i - dow) * 86_400_000).toISOString().slice(0, 10));
  return { days, from: localToIso(`${days[0]}T00:00`, tz), to: localToIso(`${new Date(noon.getTime() + (7 - dow) * 86_400_000).toISOString().slice(0, 10)}T00:00`, tz) };
}
export const REMINDER_CHOICES = [10080, 2880, 1440, 120, 60, 30, 15] as const;
