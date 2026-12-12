/** World clocks and the greeting. Pure functions of (time zone, instant): summer time comes from the zone's own rules (IANA data
 *  built into the browser), never from a fixed offset, so it changes by itself on the right dates. */
export type Clock = { zone: string; label: string };

export const isKnownZone = (zone: string): boolean => {
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+$|^UTC$/.test(zone); } catch { return false; }
};

/** Minutes east of UTC that the zone is at this instant (Tirana in winter 60, in summer 120; Toronto in winter -300). */
export function utcOffsetMinutes(zone: string, at: Date): number {
  const part = new Intl.DateTimeFormat("en", { timeZone: zone, timeZoneName: "longOffset" }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const m = /^GMT(?:([+-])(\d{2}):(\d{2}))?$/.exec(part);
  if (!m || !m[1]) return 0;
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}
export const formatOffset = (mins: number): string => {
  const a = Math.abs(mins), h = Math.floor(a / 60), mm = a % 60;
  return `UTC${mins < 0 ? "-" : "+"}${h}${mm ? `:${String(mm).padStart(2, "0")}` : ""}`;
};

/** "13:05", the short weekday and the UTC offset, in the given language. Digits stay Latin so times read the same in Arabic. */
export function clockParts(zone: string, at: Date, locale: string): { time: string; day: string; offset: string } {
  const lang = locale.startsWith("ar") ? "ar-u-nu-latn" : locale;
  return {
    time: new Intl.DateTimeFormat(lang, { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at),
    day: new Intl.DateTimeFormat(lang, { timeZone: zone, weekday: "short" }).format(at),
    offset: formatOffset(utcOffsetMinutes(zone, at)),
  };
}

export type Period = "morning" | "afternoon" | "evening" | "night";
/** 05–11 morning, 12–17 afternoon, 18–21 evening, 22–04 night. */
export const greetingPeriod = (hour: number): Period => (hour >= 5 && hour < 12 ? "morning" : hour >= 12 && hour < 18 ? "afternoon" : hour >= 18 && hour < 22 ? "evening" : "night");
export const firstName = (displayName: string): string => displayName.trim().split(/\s+/)[0] ?? "";
