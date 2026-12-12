/**
 * Pure helpers behind the DateInput field. Dates are stored as ISO text (yyyy-mm-dd, or yyyy-mm for a month field) and shown to people
 * as day/month/year, the order used where this business operates. Reading what was typed is delegated to @globe-bridge/normalize
 * (Arabic and other digits are accepted; a two-digit year or a day-month swap is never guessed).
 */
import { normalizeDigits, parseFlexibleDate } from "@globe-bridge/normalize";

export type DateMode = "date" | "month";

const ch = (n: number) => String.fromCharCode(n);
// Invisible direction marks that Arabic keyboards and pasted text carry: LRM, RLM, embeddings/overrides, isolates.
const BIDI_MARKS = new RegExp(`[${ch(0x200e)}${ch(0x200f)}${ch(0x202a)}-${ch(0x202e)}${ch(0x2066)}-${ch(0x2069)}]`, "g");

/** What to show in the box after the person typed or pasted `raw`. Digits-only input gets its slashes; deleting is never fought. */
export function maskTyping(raw: string, mode: DateMode, previous: string): string {
  const s = normalizeDigits(raw).replace(BIDI_MARKS, "");
  if (/^\d{4}-/.test(s)) return s.replace(/[^\d-]/g, "").slice(0, mode === "date" ? 10 : 7); // a pasted ISO date is taken as it is
  const cleaned = s.replace(/[^\d/.\-\s]/g, "").slice(0, 10);
  if (s.length < previous.length) return cleaned; // deleting: never fight the person
  // Separators sitting where this mask puts its own slashes are ours; anything else (5-3-1990, 1/5/1990) is the person's own style.
  const mine = mode === "date" ? [2, 5] : [2];
  if ([...cleaned].some((ch, i) => /[/.\-\s]/.test(ch) && !(ch === "/" && mine.includes(i)))) return cleaned;
  const d = cleaned.replace(/\D/g, "");
  if (mode === "month") return d.length <= 2 ? d : `${d.slice(0, 2)}/${d.slice(2, 6)}`;
  if (d.length <= 2) return d;
  if (d.length <= 4) return `${d.slice(0, 2)}/${d.slice(2)}`;
  return `${d.slice(0, 2)}/${d.slice(2, 4)}/${d.slice(4, 8)}`;
}

/** Text → ISO, or null when it is not a complete, real date (month mode: yyyy-mm). */
export function parseTyped(text: string, mode: DateMode): string | null {
  if (mode === "date") return parseFlexibleDate(text);
  const s = normalizeDigits(text).replace(BIDI_MARKS, "").trim();
  let m = /^(\d{1,2})\s*[/.\-]\s*(\d{4})$/.exec(s);
  if (m) { const mo = Number(m[1]); return mo >= 1 && mo <= 12 ? `${m[2]}-${String(mo).padStart(2, "0")}` : null; }
  m = /^(\d{4})-(\d{2})$/.exec(s);
  if (m) { const mo = Number(m[2]); return mo >= 1 && mo <= 12 ? `${m[1]}-${m[2]}` : null; }
  return null;
}

/** ISO → what people read: 12/05/1990 or 05/2026. Anything that is not a valid ISO value shows as an empty box. */
export function isoToDisplay(iso: string, mode: DateMode): string {
  if (mode === "date") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
    return m && parseFlexibleDate(iso) ? `${m[3]}/${m[2]}/${m[1]}` : "";
  }
  const m = /^(\d{4})-(\d{2})/.exec(iso);
  return m && Number(m[2]) >= 1 && Number(m[2]) <= 12 ? `${m[2]}/${m[1]}` : "";
}

/** Is `iso` outside the allowed range? Compares like with like (a month field only looks at yyyy-mm). */
export function rangeError(iso: string, mode: DateMode, min?: string, max?: string): "min" | "max" | null {
  const n = mode === "date" ? 10 : 7;
  if (min && iso < min.slice(0, n)) return "min";
  if (max && iso > max.slice(0, n)) return "max";
  return null;
}

// ---------------------------------------------------------------- calendar arithmetic (UTC, so no timezone can shift a day)
export const pad2 = (n: number) => String(n).padStart(2, "0");
export const toIso = (y: number, m: number, d: number) => `${String(y).padStart(4, "0")}-${pad2(m)}-${pad2(d)}`;
export const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
/** 0 = Monday … 6 = Sunday (the operational week runs Monday to Sunday). */
export const weekdayMonFirst = (y: number, m: number, d: number) => (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;

export function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return toIso(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}
/** Same day in another month; a 31st lands on the last day of a shorter month. */
export function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const idx = y * 12 + (m - 1) + n;
  const ny = Math.floor(idx / 12), nm = (idx % 12) + 1;
  return toIso(ny, nm, Math.min(d, daysInMonth(ny, nm)));
}

export type Cell = { iso: string; day: number; inMonth: boolean };
/** Six Monday-first weeks covering the month, so the grid never changes height. */
export function monthGrid(y: number, m: number): Cell[] {
  const lead = weekdayMonFirst(y, m, 1);
  const first = toIso(y, m, 1);
  return Array.from({ length: 42 }, (_, i) => {
    const iso = addDays(first, i - lead);
    return { iso, day: Number(iso.slice(8)), inMonth: iso.slice(0, 7) === first.slice(0, 7) };
  });
}

/** Today's calendar day in the operational timezone (Europe/Tirane), not the device's. */
export function todayIso(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Tirane", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
