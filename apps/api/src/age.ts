/** "Today" as a calendar date in a given IANA time zone (the business runs on Europe/Tirane), independent of the server's own zone. */
export function todayIn(tz: string, now: Date = new Date()): { y: number; m: number; d: number } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { y: get("year"), m: get("month"), d: get("day") };
}

/** Whole years completed on `today`, from a plain calendar date "YYYY-MM-DD". No time-zone arithmetic, so no off-by-one near midnight.
 *  A 29 February birthday counts as completed on 1 March in a common year. Returns null for an invalid date or one after today. */
export function ageOn(dob: string, today: { y: number; m: number; d: number }): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dob);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const real = new Date(Date.UTC(y, mo - 1, d));
  if (real.getUTCFullYear() !== y || real.getUTCMonth() !== mo - 1 || real.getUTCDate() !== d) return null; // e.g. 2023-02-30
  if (y > today.y || (y === today.y && (mo > today.m || (mo === today.m && d > today.d)))) return null;
  let age = today.y - y;
  if (today.m < mo || (today.m === mo && today.d < d)) age--;
  return age;
}
