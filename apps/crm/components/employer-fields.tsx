"use client";
import { Field, Input, Select, Textarea } from "@globe-bridge/ui";
import { useI18n } from "@/lib/i18n-context";
import { sortedCountries, type EmployerStatus } from "@/lib/employers";

export type EmployerDraft = {
  name: string; country: string; city: string; industry: string; website: string; registrationNo: string; notes: string; status: EmployerStatus;
};
export const emptyEmployer: EmployerDraft = { name: "", country: "", city: "", industry: "", website: "", registrationNo: "", notes: "", status: "prospect" };

/** Shared by create and edit so both forms validate and render identically. */
export function EmployerFields({ value, onChange, errors, disabled }: { value: EmployerDraft; onChange: (d: EmployerDraft) => void; errors: Record<string, string>; disabled?: boolean }) {
  const { t, locale } = useI18n();
  const set = (k: keyof EmployerDraft) => (e: { target: { value: string } }) => onChange({ ...value, [k]: e.target.value });
  const text = (k: keyof EmployerDraft, label: string, max: number, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <Field label={label} htmlFor={k} error={errors[k]}>
      <Input id={k} maxLength={max} autoComplete="off" disabled={disabled} value={value[k]} aria-invalid={Boolean(errors[k])} onChange={set(k)} {...extra} />
    </Field>
  );
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <div className="sm:col-span-2">{text("name", t.emp.name, 200, { required: true, dir: "auto" })}</div>
      <Field label={t.emp.country} htmlFor="country" error={errors["country"]}>
        <Select id="country" required disabled={disabled} value={value.country} aria-invalid={Boolean(errors["country"])} onChange={set("country")}>
          <option value="" disabled>—</option>
          {sortedCountries(locale).map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
        </Select>
      </Field>
      {text("city", t.emp.city, 120)}
      {text("industry", t.emp.industry, 120)}
      <Field label={t.emp.status} htmlFor="status" error={errors["status"]}>
        <Select id="status" disabled={disabled} value={value.status} onChange={set("status")}>
          {(["prospect", "active", "inactive"] as const).map((s) => <option key={s} value={s}>{t.emp.statuses[s]}</option>)}
        </Select>
      </Field>
      {text("website", t.emp.website, 300, { type: "url", inputMode: "url", dir: "ltr", placeholder: "https://" })}
      {text("registrationNo", t.emp.registrationNo, 80, { dir: "ltr" })}
      <div className="sm:col-span-2">
        <Field label={t.emp.notes} htmlFor="notes" error={errors["notes"]}>
          <Textarea id="notes" rows={3} maxLength={2000} disabled={disabled} value={value.notes} onChange={set("notes")} />
        </Field>
      </div>
    </div>
  );
}
