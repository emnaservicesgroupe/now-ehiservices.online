"use client";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@globe-bridge/ui";
import { useI18n } from "@/lib/i18n-context";
import {
  addDays, addMonths, isoToDisplay, maskTyping, monthGrid, pad2, parseTyped, rangeError, todayIso, toIso, weekdayMonFirst, type DateMode,
} from "@/lib/date-input";

type Evt = { target: { value: string } };
export type DateInputProps = {
  id?: string;
  /** ISO text: yyyy-mm-dd (yyyy-mm in month mode), or "" when empty. */
  value: string;
  /** Called with the ISO text, in the same shape a native input's change event has (`e.target.value`). */
  onChange?: (e: Evt) => void;
  mode?: DateMode;
  min?: string;
  max?: string;
  disabled?: boolean;
  required?: boolean;
  className?: string;
  name?: string;
  autoFocus?: boolean;
  "aria-invalid"?: boolean | "true" | "false";
  "data-testid"?: string;
};

const CONTROL = "block w-full min-h-11 rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 placeholder:text-slate-500 focus:border-navy-900 aria-[invalid=true]:border-red-700 disabled:bg-slate-50 disabled:text-slate-500";
const POPOVER_WIDTH = 308;

/**
 * A date the way people write it: one box, day/month/year, with a real calendar behind a button. It replaces the browser's own date
 * control, whose look and typing order change with the browser and device (Safari shows a pre-filled-looking US-order field).
 * Typing: digits get their slashes by themselves; Arabic digits, 12-05-1990, 12.05.1990 and 1990-05-12 are all understood; a
 * two-digit year is never guessed. The value handed back is always ISO, or "" while the text is empty or not yet a real date.
 */
export function DateInput({ id, value, onChange, mode = "date", min, max, disabled, required, className, name, autoFocus, ...rest }: DateInputProps) {
  const { t, f, locale, dir } = useI18n();
  const rtl = dir === "rtl";
  const uid = useId();
  const inputId = id ?? `${uid}-date`;
  const errId = `${inputId}-date-err`;
  const [text, setText] = useState(() => isoToDisplay(value, mode));
  const [touched, setTouched] = useState(false);
  const [open, setOpen] = useState(false);
  const emitted = useRef(value);
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  // The value changed from outside (a record was loaded, a form was reset): show it.
  useEffect(() => {
    if (value !== emitted.current) { emitted.current = value; setText(isoToDisplay(value, mode)); }
  }, [value, mode]);

  const parsed = text.trim() === "" ? "" : parseTyped(text, mode); // "" empty · null unreadable · string = ISO
  const n = mode === "date" ? 10 : 7;
  const show = (iso: string) => isoToDisplay(iso.slice(0, n), mode);
  const message = useMemo(() => {
    if (parsed === null) return mode === "date" ? t.dt.invalid : t.dt.invalidMonth;
    if (!parsed) return "";
    const r = rangeError(parsed, mode, min, max);
    if (r === "min" && min) return f(t.dt.tooEarly, { min: show(min) });
    if (r === "max" && max) return f(t.dt.tooLate, { max: show(max) });
    return "";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsed, mode, min, max, t, f]);

  // Also stops a native form submit while the text is not a usable date.
  useEffect(() => { inputRef.current?.setCustomValidity(message); }, [message]);

  const emit = (iso: string) => {
    if (iso !== emitted.current) { emitted.current = iso; onChange?.({ target: { value: iso } }); }
  };
  const onText = (e: React.ChangeEvent<HTMLInputElement>) => {
    const masked = maskTyping(e.target.value, mode, text);
    const iso = masked.trim() === "" ? "" : parseTyped(masked, mode);
    setText(iso && /^\d{4}-/.test(masked) ? isoToDisplay(iso, mode) : masked); // an ISO date typed or pasted is shown in the standard shape at once
    emit(iso ?? "");
  };
  const onBlur = () => {
    setTouched(true);
    if (parsed) setText(isoToDisplay(parsed, mode));
  };
  const pick = (iso: string) => {
    emit(iso); setText(isoToDisplay(iso, mode)); setTouched(true); setOpen(false);
    inputRef.current?.focus();
  };
  const clear = () => { emit(""); setText(""); setOpen(false); inputRef.current?.focus(); };

  const showError = (touched && message !== "") || rest["aria-invalid"] === true || rest["aria-invalid"] === "true";
  const padStyle = rtl ? { paddingLeft: "2.75rem" } : { paddingRight: "2.75rem" };

  // ---------------------------------------------------------------- calendar popover
  const popRef = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState("2000-01-01"); // the day (or month, in month mode) that has keyboard focus
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const focusCursor = useRef(false);
  const dayRefs = useRef(new Map<string, HTMLButtonElement>());

  const close = () => { setOpen(false); setPos(null); };
  const openCalendar = () => {
    const today = todayIso();
    const base = typeof parsed === "string" && parsed ? parsed : today;
    let start = mode === "date" ? base : `${base.slice(0, 7)}-01`;
    if (mode === "date") { if (min && start < min) start = min; if (max && start > max) start = max; }
    setCursor(start.length === 7 ? `${start}-01` : start);
    focusCursor.current = true;
    setPos(null);
    setOpen(true);
  };

  // Keeps the calendar anchored under (or above, when there is no room below) its field, wherever the page has scrolled to.
  const place = () => {
    if (!wrapRef.current || !popRef.current) return;
    const r = wrapRef.current.getBoundingClientRect();
    const h = popRef.current.offsetHeight;
    let left = rtl ? r.right - POPOVER_WIDTH : r.left;
    left = Math.max(8, Math.min(left, window.innerWidth - POPOVER_WIDTH - 8));
    let top = r.bottom + 4;
    if (top + h > window.innerHeight - 8 && r.top - h - 4 > 8) top = r.top - h - 4;
    setPos((p) => (p && Math.abs(p.top - top) < 0.5 && Math.abs(p.left - left) < 0.5 ? p : { top, left }));
  };
  useLayoutEffect(() => { if (open) place(); }, [open, rtl, cursor.slice(0, 7)]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      const el = e.target as Node;
      if (!popRef.current?.contains(el) && !wrapRef.current?.contains(el)) close();
    };
    // Scrolling or resizing moves the field, so the calendar follows it (closing on scroll also fired for a scroll that began before the click).
    const follow = () => place();
    document.addEventListener("pointerdown", away);
    window.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    return () => { document.removeEventListener("pointerdown", away); window.removeEventListener("scroll", follow, true); window.removeEventListener("resize", follow); };
  }, [open, rtl]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (open && pos && focusCursor.current) { dayRefs.current.get(cursor)?.focus(); focusCursor.current = false; }
  }, [open, pos, cursor]);

  const loc = locale === "ar" ? "ar-u-nu-latn" : "en-GB";
  const monthNames = useMemo(() => Array.from({ length: 12 }, (_, i) => new Intl.DateTimeFormat(loc, { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2021, i, 1)))), [loc]);
  const weekdays = useMemo(() => Array.from({ length: 7 }, (_, i) => new Intl.DateTimeFormat(loc, { weekday: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2021, 0, 4 + i)))), [loc]); // 4 Jan 2021 was a Monday
  const longDate = (iso: string) => new Intl.DateTimeFormat(loc, { dateStyle: "long", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`));

  const cy = Number(cursor.slice(0, 4)), cm = Number(cursor.slice(5, 7)), cd = Number(cursor.slice(8, 10));
  const minYear = min ? Number(min.slice(0, 4)) : 1900;
  const maxYear = max ? Number(max.slice(0, 4)) : 2100;
  const years = useMemo(() => {
    const lo = Math.min(minYear, cy), hi = Math.max(maxYear, cy);
    return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  }, [minYear, maxYear, cy]);
  const outside = (iso: string) => rangeError(iso, mode, min, max) !== null;
  const go = (iso: string) => { focusCursor.current = true; setCursor(iso); };
  const setYM = (y: number, m: number) => setCursor(toIso(y, m, Math.min(cd, new Date(Date.UTC(y, m, 0)).getUTCDate())));
  const selected = typeof parsed === "string" && parsed ? parsed.slice(0, n) : "";
  const today = todayIso();

  const onGridKey = (e: React.KeyboardEvent) => {
    const side = rtl ? -1 : 1;
    const dow = weekdayMonFirst(cy, cm, cd);
    const move: Record<string, string> = mode === "date"
      ? {
          ArrowRight: addDays(cursor, side), ArrowLeft: addDays(cursor, -side), ArrowDown: addDays(cursor, 7), ArrowUp: addDays(cursor, -7),
          PageDown: addMonths(cursor, e.shiftKey ? 12 : 1), PageUp: addMonths(cursor, e.shiftKey ? -12 : -1),
          Home: addDays(cursor, -dow), End: addDays(cursor, 6 - dow),
        }
      : {
          ArrowRight: addMonths(cursor, side), ArrowLeft: addMonths(cursor, -side), ArrowDown: addMonths(cursor, 3), ArrowUp: addMonths(cursor, -3),
          PageDown: addMonths(cursor, 12), PageUp: addMonths(cursor, -12),
        };
    const next = move[e.key];
    if (next) { e.preventDefault(); go(next); }
  };
  const onPopKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); btnRef.current?.focus(); return; }
    if (e.key === "Tab" && popRef.current) {
      const items = Array.from(popRef.current.querySelectorAll<HTMLElement>("button:not([tabindex='-1']), select")).filter((el) => !el.hasAttribute("disabled"));
      const first = items[0], last = items[items.length - 1];
      if (!first || !last) return;
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  };

  const PrevIcon = rtl ? ChevronRight : ChevronLeft;
  const NextIcon = rtl ? ChevronLeft : ChevronRight;
  const navBtn = "grid size-9 place-items-center rounded text-slate-700 hover:bg-brand-50";
  const sel = "min-h-9 rounded-md border border-slate-300 bg-white px-2 text-sm text-slate-900";

  return (
    <div ref={wrapRef} className={className}>
      <div className="relative">
        <input
          ref={inputRef} id={inputId} name={name} type="text" inputMode="numeric" autoComplete="off" dir="ltr" maxLength={10}
          className={cn(CONTROL, rtl && "text-end")} style={padStyle}
          placeholder={mode === "date" ? t.dt.placeholder : t.dt.placeholderMonth}
          value={text} onChange={onText} onBlur={onBlur} onInvalid={() => setTouched(true)}
          onKeyDown={(e) => { if (e.key === "Escape" && open) { e.stopPropagation(); close(); } }}
          disabled={disabled} required={required} autoFocus={autoFocus}
          aria-invalid={showError ? true : undefined} aria-describedby={showError && message ? errId : undefined}
          data-testid={rest["data-testid"]}
        />
        <button
          ref={btnRef} type="button" disabled={disabled} aria-label={t.dt.open} aria-haspopup="dialog" aria-expanded={open}
          onClick={() => (open ? close() : openCalendar())}
          className={cn("absolute inset-y-0 grid w-11 place-items-center rounded text-slate-600 hover:text-navy-900 disabled:opacity-40", rtl ? "left-0" : "right-0")}
        >
          <CalendarDays className="size-5" aria-hidden />
        </button>
      </div>
      {showError && message && <p id={errId} className="mt-1.5 text-xs font-medium text-red-800">{message}</p>}

      {open && createPortal(
        <div
          ref={popRef} role="dialog" aria-label={mode === "date" ? t.dt.dialog : t.dt.dialogMonth} dir={dir} onKeyDown={onPopKey}
          style={{ position: "fixed", top: pos?.top ?? 0, left: pos?.left ?? 0, width: POPOVER_WIDTH, visibility: pos ? "visible" : "hidden" }}
          className="z-[60] rounded-lg border border-slate-200 bg-white p-3 shadow-xl print:hidden"
        >
          <div className="mb-2 flex items-center gap-1">
            <button type="button" className={navBtn} aria-label={mode === "date" ? t.dt.prev : t.dt.prevYear} onClick={() => go(addMonths(cursor, mode === "date" ? -1 : -12))}><PrevIcon className="size-4" aria-hidden /></button>
            {mode === "date" && (
              <select aria-label={t.dt.month} className={cn(sel, "min-w-0 flex-1")} value={cm} onChange={(e) => setYM(cy, Number(e.target.value))}>
                {monthNames.map((name, i) => <option key={name} value={i + 1}>{name}</option>)}
              </select>
            )}
            <select aria-label={t.dt.year} className={cn(sel, mode === "date" ? "w-[5.5rem]" : "min-w-0 flex-1")} value={cy} onChange={(e) => setYM(Number(e.target.value), cm)}>
              {years.map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
            <button type="button" className={navBtn} aria-label={mode === "date" ? t.dt.next : t.dt.nextYear} onClick={() => go(addMonths(cursor, mode === "date" ? 1 : 12))}><NextIcon className="size-4" aria-hidden /></button>
          </div>

          {mode === "date" ? (
            <>
              <div className="grid grid-cols-7 text-center text-xs font-medium text-slate-600" aria-hidden>{weekdays.map((w) => <span key={w} className="py-1">{w}</span>)}</div>
              <div className="grid grid-cols-7 gap-y-0.5" onKeyDown={onGridKey}>
                {monthGrid(cy, cm).map((c) => {
                  const off = outside(c.iso);
                  const isSel = c.iso === selected;
                  return (
                    <button
                      key={c.iso} type="button" tabIndex={c.iso === cursor ? 0 : -1} aria-label={longDate(c.iso)} aria-pressed={isSel} aria-current={c.iso === today ? "date" : undefined} aria-disabled={off || undefined}
                      ref={(el) => { if (el) dayRefs.current.set(c.iso, el); else dayRefs.current.delete(c.iso); }}
                      onClick={() => { if (!off) pick(c.iso); }}
                      className={cn(
                        "mx-auto grid size-9 place-items-center rounded-md text-sm tabular-nums",
                        isSel ? "bg-navy-900 font-semibold text-white" : off ? "cursor-not-allowed text-slate-400" : c.inMonth ? "text-slate-900 hover:bg-brand-50" : "text-slate-600 hover:bg-brand-50",
                        c.iso === today && !isSel && "ring-1 ring-gold-500",
                      )}
                    >{c.day}</button>
                  );
                })}
              </div>
            </>
          ) : (
            <div className="grid grid-cols-3 gap-1" onKeyDown={onGridKey}>
              {monthNames.map((name, i) => {
                const iso = `${cy}-${pad2(i + 1)}`;
                const isSel = iso === selected;
                const off = outside(iso);
                return (
                  <button
                    key={name} type="button" tabIndex={i + 1 === cm ? 0 : -1} aria-pressed={isSel} aria-disabled={off || undefined}
                    ref={(el) => { const k = `${cy}-${pad2(i + 1)}-01`; if (el) dayRefs.current.set(k, el); else dayRefs.current.delete(k); }}
                    onClick={() => { if (!off) pick(iso); }}
                    className={cn("min-h-11 rounded-md px-1 text-sm", isSel ? "bg-navy-900 font-semibold text-white" : off ? "cursor-not-allowed text-slate-400" : "text-slate-900 hover:bg-brand-50", iso === today.slice(0, 7) && !isSel && "ring-1 ring-gold-500")}
                  >{name}</button>
                );
              })}
            </div>
          )}

          <div className="mt-2 flex items-center justify-between border-t border-slate-100 pt-2">
            <button type="button" className="min-h-9 rounded px-2 text-sm font-medium text-navy-900 hover:bg-brand-50 aria-disabled:cursor-not-allowed aria-disabled:text-slate-400"
              aria-disabled={outside(today.slice(0, n)) || undefined} onClick={() => { if (!outside(today.slice(0, n))) pick(today.slice(0, n)); }}>{t.dt.today}</button>
            {!required && <button type="button" className="min-h-9 rounded px-2 text-sm font-medium text-slate-700 hover:bg-brand-50" onClick={clear}>{t.dt.clear}</button>}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
