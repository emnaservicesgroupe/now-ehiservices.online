import { BedDouble, CalendarClock, Clock, MapPin, Users, Utensils, Wallet } from "lucide-react";
import { fmt, type Dict, type Locale } from "@/lib/content";
import { day, money, place, type PublicJob } from "@/lib/jobs";

/** Facts about a public job, as a list. Only what the API returned; nothing is guessed. */
export function JobFacts({ j, d, locale, full = false }: { j: PublicJob; d: Dict; locale: Locale; full?: boolean }) {
  const t = d.jobs;
  const salary = j.currency && (j.salaryMin != null || j.salaryMax != null)
    ? [j.salaryMin, j.salaryMax].filter((v, i, a): v is number => v != null && a.indexOf(v) === i).map((v) => money(v, j.currency!, locale)).join(" – ")
      + (j.grossNet ? ` (${t[j.grossNet]})` : "")
    : t.salaryHidden;
  const rows: Array<[typeof MapPin, string]> = [
    [MapPin, place(j, locale)],
    [Users, j.positions === 1 ? t.position1 : fmt(t.positions, { n: j.positions })],
    [Wallet, salary],
  ];
  if (full) {
    if (j.hoursPerWeek) rows.push([Clock, fmt(t.hours, { n: j.hoursPerWeek })]);
    if (j.accommodation !== null) rows.push([BedDouble, j.accommodation ? t.accommodation : t.noAccommodation]);
    if (j.meals !== null) rows.push([Utensils, j.meals ? t.meals : t.noMeals]);
  }
  if (j.deadline) rows.push([CalendarClock, fmt(t.deadline, { date: day(j.deadline, locale) })]);
  return (
    <ul className="space-y-1.5 text-sm text-slate-700">
      {rows.map(([Icon, text]) => (
        <li key={text} className="flex items-start gap-2"><Icon className="mt-0.5 size-4 shrink-0 text-slate-500" aria-hidden /><span>{text}</span></li>
      ))}
    </ul>
  );
}
