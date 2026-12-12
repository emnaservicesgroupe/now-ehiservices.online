"use client";
import { Field, Input, Select } from "@globe-bridge/ui";
import { useI18n } from "@/lib/i18n-context";
import type { Draft, Sex } from "@/lib/candidates";
import { DateInput } from "@/components/date-input";

export type { Draft };

/** Countries offered as a destination. A managed reference list replaces this later (docs/10); the stored value is an ISO code. */
const DESTINATIONS = ["AL", "IT", "RO", "CA", "HU", "BG", "HR", "SK", "GR", "CY", "AM"] as const;
/** Nationalities offered (ISO codes). A managed reference list replaces this later (docs/10). */
export const NATIONALITIES = ["TN", "DZ", "MA", "EG", "LY", "PK", "IN", "BD", "NP", "LK", "PH", "ID", "VN", "TR", "UA", "GE", "MD", "AL", "RO", "BG", "HU", "HR", "SK", "GR", "CY", "AM"] as const;
export const DESTINATION_CODES = DESTINATIONS;
const today = () => new Date().toISOString().slice(0, 10);

/** Shared by create and edit so both forms validate and render identically. */
export function CandidateFields({ value, onChange, errors, disabled, idPrefix = "" }: { value: Draft; onChange: (d: Draft) => void; errors: Record<string, string>; disabled?: boolean; idPrefix?: string }) {
  const { t } = useI18n();
  const set = (k: keyof Draft) => (e: { target: { value: string } }) => onChange({ ...value, [k]: e.target.value });
  // A second copy of this form on the same page (the assistant's) gets its own ids, so every label stays tied to its own box.
  const id = (k: string) => idPrefix + k;
  const text = (k: keyof Draft, label: string, extra: { required?: boolean; hint?: string } = {}) => (
    <Field label={label} htmlFor={id(k)} error={errors[k]} hint={extra.hint}>
      <Input id={id(k)} required={extra.required} maxLength={120} autoComplete="off" disabled={disabled} value={value[k]} aria-invalid={Boolean(errors[k])} onChange={set(k)} />
    </Field>
  );
  return (
    <>
      {text("givenNames", t.cand.givenNames, { required: true })}
      {text("familyName", t.cand.familyName, { required: true })}
      <Field label={t.cand.sex} htmlFor={id("sex")} error={errors["sex"]}>
        <Select id={id("sex")} disabled={disabled} value={value.sex} onChange={(e) => onChange({ ...value, sex: e.target.value as Sex })}>
          <option value="male">{t.common.male}</option><option value="female">{t.common.female}</option><option value="unknown">{t.common.unknown}</option>
        </Select>
      </Field>

      <fieldset className="space-y-4 border-t border-slate-200 pt-4">
        <legend className="mb-1 text-sm font-semibold text-navy-900">{t.person.title}</legend>
        <Field label={t.person.dob} htmlFor={id("dateOfBirth")} error={errors["dateOfBirth"]} hint={t.person.dobHint}>
          <DateInput id={id("dateOfBirth")} min="1900-01-01" max={today()} disabled={disabled} value={value.dateOfBirth} aria-invalid={Boolean(errors["dateOfBirth"])} onChange={set("dateOfBirth")} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          {text("fatherGivenNames", t.person.fatherGiven)}
          {text("fatherFamilyName", t.person.fatherFamily)}
          {text("motherGivenNames", t.person.motherGiven)}
          {text("motherFamilyName", t.person.motherFamily)}
        </div>
        <Field label={t.person.profession} htmlFor={id("profession")} error={errors["profession"]} hint={t.person.professionHint}>
          <Input id={id("profession")} maxLength={120} autoComplete="off" disabled={disabled} value={value.profession} aria-invalid={Boolean(errors["profession"])} onChange={set("profession")} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t.person.nationality} htmlFor={id("nationality")} error={errors["nationality"]}>
            <Select id={id("nationality")} disabled={disabled} value={value.nationality} onChange={set("nationality")}>
              <option value="">{t.person.notSet}</option>
              {NATIONALITIES.map((c) => <option key={c} value={c}>{t.person.countries[c]}</option>)}
            </Select>
          </Field>
          <Field label={t.person.passportExpiry} htmlFor={id("passportExpiry")} error={errors["passportExpiry"]} hint={t.person.passportExpiryHint}>
            <DateInput id={id("passportExpiry")} min="1950-01-01" max="2100-12-31" disabled={disabled} value={value.passportExpiry} aria-invalid={Boolean(errors["passportExpiry"])} onChange={set("passportExpiry")} />
          </Field>
        </div>
        <Field label={t.person.destination} htmlFor={id("destinationCountry")} error={errors["destinationCountry"]} hint={t.person.destinationHint}>
          <Select id={id("destinationCountry")} disabled={disabled} value={value.destinationCountry} onChange={set("destinationCountry")}>
            <option value="">{t.person.notSet}</option>
            {DESTINATIONS.map((c) => <option key={c} value={c}>{t.person.countries[c]}</option>)}
          </Select>
        </Field>
      </fieldset>
    </>
  );
}
