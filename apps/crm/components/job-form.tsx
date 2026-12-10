"use client";
import { useId, useState, type FormEvent } from "react";
import { Button, Field, Input, Select } from "@globe-bridge/ui";
import { useI18n } from "@/lib/i18n-context";
import { JOB_STATUSES, type Employer, type Job, type JobStatus } from "@/lib/applications";

/** The job order form, used for both creating and editing. Strings in, typed JSON body out. */
export type JobDraft = {
  employerId: string; title: string; titleAr: string; country: string; city: string; positions: string; salaryMin: string; salaryMax: string;
  currency: string; grossNet: string; hoursPerWeek: string; accommodation: string; meals: string; eligibility: string; deadline: string;
  description: string; publicationStatus: JobStatus; salaryPublic: string;
};
export const emptyJob = (): JobDraft => ({
  employerId: "", title: "", titleAr: "", country: "", city: "", positions: "1", salaryMin: "", salaryMax: "", currency: "EUR", grossNet: "",
  hoursPerWeek: "", accommodation: "", meals: "", eligibility: "both", deadline: "", description: "", publicationStatus: "draft", salaryPublic: "no",
});
const tri = (v: boolean | null) => (v === null ? "" : v ? "yes" : "no");
export const jobToDraft = (j: Job): JobDraft => ({
  employerId: j.employerId, title: j.title, titleAr: j.titleAr ?? "", country: j.country, city: j.city ?? "", positions: String(j.positions),
  salaryMin: j.salaryMin?.toString() ?? "", salaryMax: j.salaryMax?.toString() ?? "", currency: j.currency ?? "EUR", grossNet: j.grossNet ?? "",
  hoursPerWeek: j.hoursPerWeek?.toString() ?? "", accommodation: tri(j.accommodation), meals: tri(j.meals), eligibility: j.eligibility,
  deadline: j.deadline ?? "", description: j.description ?? "", publicationStatus: j.publicationStatus, salaryPublic: j.salaryPublic ? "yes" : "no",
});
const n = (s: string) => (s.trim() === "" ? null : Number(s));
const b = (s: string) => (s === "" ? null : s === "yes");
export function toBody(d: JobDraft, creating: boolean): Record<string, unknown> {
  const hasSalary = d.salaryMin.trim() !== "" || d.salaryMax.trim() !== "";
  return {
    ...(creating ? { employerId: d.employerId } : {}),
    title: d.title.trim(), titleAr: d.titleAr.trim() || null, country: d.country.trim().toUpperCase(), city: d.city.trim() || null,
    positions: Number(d.positions) || 1, salaryMin: n(d.salaryMin), salaryMax: n(d.salaryMax), currency: hasSalary ? d.currency.trim().toUpperCase() || null : null,
    grossNet: d.grossNet || null, hoursPerWeek: n(d.hoursPerWeek), accommodation: b(d.accommodation), meals: b(d.meals),
    eligibility: d.eligibility, deadline: d.deadline || null, description: d.description.trim() || null,
    publicationStatus: creating && !["draft", "published"].includes(d.publicationStatus) ? "draft" : d.publicationStatus,
    salaryPublic: d.salaryPublic === "yes",
  };
}

export function JobForm({ initial, employers, creating, busy, errors, onSubmit, onCancel }: {
  initial: JobDraft; employers: Employer[]; creating: boolean; busy: boolean; errors: Record<string, string>;
  onSubmit: (d: JobDraft) => void; onCancel: () => void;
}) {
  const { t } = useI18n();
  const uid = useId();
  const [d, setD] = useState(initial);
  const set = (k: keyof JobDraft) => (e: { target: { value: string } }) => setD((x) => ({ ...x, [k]: e.target.value }));
  const id = (k: string) => `${uid}-${k}`;
  const statuses = creating ? (["draft", "published"] as JobStatus[]) : JOB_STATUSES;
  const yesNo = (k: "accommodation" | "meals") => (
    <Field label={t.job[k]} htmlFor={id(k)}>
      <Select id={id(k)} value={d[k]} onChange={set(k)}>
        <option value="">{t.job.unknown}</option><option value="yes">{t.job.yes}</option><option value="no">{t.job.no}</option>
      </Select>
    </Field>
  );
  const submit = (e: FormEvent) => { e.preventDefault(); onSubmit(d); };
  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" noValidate>
      {creating && (
        <Field label={t.job.employer} htmlFor={id("emp")} error={errors["employerId"]}>
          <Select id={id("emp")} value={d.employerId} onChange={set("employerId")} required>
            <option value="">{t.job.chooseEmployer}</option>
            {employers.filter((x) => x.status === "active").map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </Select>
        </Field>
      )}
      <Field label={t.job.jobTitle} htmlFor={id("title")} error={errors["title"]}><Input id={id("title")} value={d.title} onChange={set("title")} maxLength={120} required /></Field>
      <Field label={t.job.titleAr} htmlFor={id("titleAr")} error={errors["titleAr"]}><Input id={id("titleAr")} dir="rtl" value={d.titleAr} onChange={set("titleAr")} maxLength={120} /></Field>
      <Field label={t.job.country} htmlFor={id("country")} hint={t.job.countryHint} error={errors["country"]}><Input id={id("country")} value={d.country} onChange={set("country")} maxLength={2} required autoCapitalize="characters" /></Field>
      <Field label={t.job.city} htmlFor={id("city")} error={errors["city"]}><Input id={id("city")} value={d.city} onChange={set("city")} maxLength={120} /></Field>
      <Field label={t.job.positions} htmlFor={id("positions")} error={errors["positions"]}><Input id={id("positions")} type="number" min={1} max={10000} value={d.positions} onChange={set("positions")} /></Field>
      <Field label={t.job.salaryMin} htmlFor={id("smin")} error={errors["salaryMin"]}><Input id={id("smin")} type="number" min={0} inputMode="decimal" value={d.salaryMin} onChange={set("salaryMin")} /></Field>
      <Field label={t.job.salaryMax} htmlFor={id("smax")} error={errors["salaryMax"]}><Input id={id("smax")} type="number" min={0} inputMode="decimal" value={d.salaryMax} onChange={set("salaryMax")} /></Field>
      <Field label={t.job.currency} htmlFor={id("cur")} error={errors["currency"]}><Input id={id("cur")} value={d.currency} onChange={set("currency")} maxLength={3} /></Field>
      <Field label={t.job.grossNet} htmlFor={id("gn")}>
        <Select id={id("gn")} value={d.grossNet} onChange={set("grossNet")}><option value="">{t.job.unknown}</option><option value="gross">{t.job.gross}</option><option value="net">{t.job.net}</option></Select>
      </Field>
      <Field label={t.job.hours} htmlFor={id("hours")} error={errors["hoursPerWeek"]}><Input id={id("hours")} type="number" min={1} max={84} value={d.hoursPerWeek} onChange={set("hoursPerWeek")} /></Field>
      {yesNo("accommodation")}
      {yesNo("meals")}
      <Field label={t.job.eligibility} htmlFor={id("elig")}>
        <Select id={id("elig")} value={d.eligibility} onChange={set("eligibility")}>
          <option value="both">{t.job.eligBoth}</option><option value="inside">{t.job.eligInside}</option><option value="outside">{t.job.eligOutside}</option>
        </Select>
      </Field>
      <Field label={t.job.deadline} htmlFor={id("dl")} error={errors["deadline"]}><Input id={id("dl")} type="date" value={d.deadline} onChange={set("deadline")} /></Field>
      <Field label={t.job.status} htmlFor={id("status")} hint={t.job.publishNote} error={errors["publicationStatus"]}>
        <Select id={id("status")} value={d.publicationStatus} onChange={set("publicationStatus")}>
          {statuses.map((s) => <option key={s} value={s}>{t.job.statuses[s]}</option>)}
        </Select>
      </Field>
      <Field label={t.job.salaryPublic} htmlFor={id("sp")} hint={t.job.salaryPublicHint}>
        <Select id={id("sp")} value={d.salaryPublic} onChange={set("salaryPublic")}><option value="no">{t.job.no}</option><option value="yes">{t.job.yes}</option></Select>
      </Field>
      <div className="sm:col-span-2 lg:col-span-3">
        <Field label={t.job.description} htmlFor={id("desc")} error={errors["description"]}>
          <textarea id={id("desc")} rows={4} maxLength={5000} value={d.description} onChange={set("description")}
            className="block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-navy-900" />
        </Field>
      </div>
      <div className="flex justify-end gap-2 sm:col-span-2 lg:col-span-3">
        <Button type="button" variant="ghost" onClick={onCancel}>{t.common.cancel}</Button>
        <Button type="submit" loading={busy} disabled={d.title.trim().length < 2 || d.country.trim().length !== 2 || (creating && !d.employerId)}>{creating ? t.job.create : t.common.save}</Button>
      </div>
    </form>
  );
}
