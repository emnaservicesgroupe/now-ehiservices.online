"use client";
import { Field, Input, Select, Textarea } from "@globe-bridge/ui";
import { useI18n } from "@/lib/i18n-context";
import { sortedCountries } from "@/lib/employers";
import { CURRENCIES, type Job, type JobStatus } from "@/lib/jobs";

/** Form state is all strings (what inputs hold); toBody() converts to the API shape. */
export type JobDraft = {
  title: string; titleAr: string; country: string; city: string; positions: string; salaryMin: string; salaryMax: string; currency: string;
  grossNet: string; hoursPerWeek: string; accommodation: string; meals: string; eligibility: string; deadline: string; description: string;
  publicationStatus: JobStatus; salaryPublic: string;
};
export const emptyJob = (country = ""): JobDraft => ({
  title: "", titleAr: "", country, city: "", positions: "1", salaryMin: "", salaryMax: "", currency: "EUR", grossNet: "", hoursPerWeek: "",
  accommodation: "", meals: "", eligibility: "both", deadline: "", description: "", publicationStatus: "draft", salaryPublic: "no",
});
const tri = (v: boolean | null) => (v === null ? "" : v ? "yes" : "no");
export const jobToDraft = (j: Job): JobDraft => ({
  title: j.title, titleAr: j.titleAr ?? "", country: j.country, city: j.city ?? "", positions: String(j.positions),
  salaryMin: j.salaryMin == null ? "" : String(j.salaryMin), salaryMax: j.salaryMax == null ? "" : String(j.salaryMax), currency: j.currency ?? "EUR",
  grossNet: j.grossNet ?? "", hoursPerWeek: j.hoursPerWeek == null ? "" : String(j.hoursPerWeek), accommodation: tri(j.accommodation), meals: tri(j.meals),
  eligibility: j.eligibility, deadline: j.deadline ?? "", description: j.description ?? "", publicationStatus: j.publicationStatus,
  salaryPublic: j.salaryPublic ? "yes" : "no",
});
const n = (s: string) => (s.trim() === "" ? null : Number(s));
const b = (s: string) => (s === "" ? null : s === "yes");
export function toBody(d: JobDraft, opts: { forCreate: boolean }) {
  const hasSalary = d.salaryMin.trim() !== "" || d.salaryMax.trim() !== "";
  const body: Record<string, unknown> = {
    title: d.title, titleAr: d.titleAr, country: d.country, city: d.city, positions: Number(d.positions || "1"),
    salaryMin: n(d.salaryMin), salaryMax: n(d.salaryMax), currency: hasSalary ? d.currency : (opts.forCreate ? "" : null),
    grossNet: d.grossNet || null, hoursPerWeek: n(d.hoursPerWeek), accommodation: b(d.accommodation), meals: b(d.meals),
    eligibility: d.eligibility, deadline: d.deadline, description: d.description, publicationStatus: d.publicationStatus,
    salaryPublic: d.salaryPublic === "yes",
  };
  if (opts.forCreate && !["draft", "published"].includes(d.publicationStatus)) body["publicationStatus"] = "draft";
  return body;
}

export function JobFields({ value, onChange, errors, disabled, creating }: {
  value: JobDraft; onChange: (d: JobDraft) => void; errors: Record<string, string>; disabled?: boolean; creating?: boolean;
}) {
  const { t, locale } = useI18n();
  const set = (k: keyof JobDraft) => (e: { target: { value: string } }) => onChange({ ...value, [k]: e.target.value });
  const text = (k: keyof JobDraft, label: string, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <Field label={label} htmlFor={`job-${k}`} error={errors[k]}>
      <Input id={`job-${k}`} autoComplete="off" disabled={disabled} value={value[k]} aria-invalid={Boolean(errors[k])} onChange={set(k)} {...extra} />
    </Field>
  );
  const yesNo = (k: "accommodation" | "meals", label: string) => (
    <Field label={label} htmlFor={`job-${k}`} error={errors[k]}>
      <Select id={`job-${k}`} disabled={disabled} value={value[k]} onChange={set(k)}>
        <option value="">{t.job.notSet}</option><option value="yes">{t.job.yes}</option><option value="no">{t.job.no}</option>
      </Select>
    </Field>
  );
  const statuses: JobStatus[] = creating ? ["draft", "published"] : ["draft", "published", "paused", "filled", "expired"];
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <div className="sm:col-span-2">{text("title", t.job.jobTitle, { required: true, maxLength: 200, dir: "auto" })}</div>
      <div className="sm:col-span-2">{text("titleAr", t.job.jobTitleAr, { maxLength: 200, dir: "rtl", lang: "ar" })}</div>
      <Field label={t.job.country} htmlFor="job-country" error={errors["country"]}>
        <Select id="job-country" required disabled={disabled} value={value.country} aria-invalid={Boolean(errors["country"])} onChange={set("country")}>
          <option value="" disabled>—</option>
          {sortedCountries(locale).map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
        </Select>
      </Field>
      {text("city", t.job.city, { maxLength: 120 })}
      {text("positions", t.job.positions, { type: "number", inputMode: "numeric", min: 1, max: 10000, dir: "ltr" })}
      <Field label={t.job.status} htmlFor="job-publicationStatus" error={errors["publicationStatus"]} hint={t.job.publishNote}>
        <Select id="job-publicationStatus" disabled={disabled} value={value.publicationStatus} onChange={set("publicationStatus")}>
          {statuses.map((s) => <option key={s} value={s}>{t.job.statuses[s]}</option>)}
        </Select>
      </Field>
      {text("salaryMin", t.job.salaryMin, { type: "number", inputMode: "decimal", min: 0, step: "any", dir: "ltr" })}
      {text("salaryMax", t.job.salaryMax, { type: "number", inputMode: "decimal", min: 0, step: "any", dir: "ltr" })}
      <Field label={t.job.currency} htmlFor="job-currency" error={errors["currency"]}>
        <Select id="job-currency" disabled={disabled} value={value.currency} onChange={set("currency")}>
          {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
        </Select>
      </Field>
      <Field label={t.job.grossNet} htmlFor="job-grossNet" error={errors["grossNet"]}>
        <Select id="job-grossNet" disabled={disabled} value={value.grossNet} onChange={set("grossNet")}>
          <option value="">{t.job.notSet}</option><option value="gross">{t.job.gross}</option><option value="net">{t.job.net}</option>
        </Select>
      </Field>
      {text("hoursPerWeek", t.job.hours, { type: "number", inputMode: "numeric", min: 1, max: 84, dir: "ltr" })}
      {text("deadline", t.job.deadline, { type: "date", dir: "ltr" })}
      {yesNo("accommodation", t.job.accommodation)}
      {yesNo("meals", t.job.meals)}
      <Field label={t.job.salaryPublic} htmlFor="job-salaryPublic" hint={t.job.salaryPublicHint}>
        <Select id="job-salaryPublic" disabled={disabled} value={value.salaryPublic} onChange={set("salaryPublic")}>
          <option value="no">{t.job.no}</option><option value="yes">{t.job.yes}</option>
        </Select>
      </Field>
      <div className="sm:col-span-2">
        <Field label={t.job.eligibility} htmlFor="job-eligibility" error={errors["eligibility"]}>
          <Select id="job-eligibility" disabled={disabled} value={value.eligibility} onChange={set("eligibility")}>
            {(["both", "inside", "outside"] as const).map((e) => <option key={e} value={e}>{t.job.eligibilities[e]}</option>)}
          </Select>
        </Field>
      </div>
      <div className="sm:col-span-2">
        <Field label={t.job.description} htmlFor="job-description" error={errors["description"]}>
          <Textarea id="job-description" rows={4} maxLength={5000} dir="auto" disabled={disabled} value={value.description} onChange={set("description")} />
        </Field>
      </div>
    </div>
  );
}
