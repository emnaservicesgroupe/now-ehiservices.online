"use client";
import { Field, Input, Select } from "@globe-bridge/ui";
import { useI18n } from "@/lib/i18n-context";
import type { Sex } from "@/lib/candidates";

export type Draft = { givenNames: string; familyName: string; sex: Sex };

/** Shared by create and edit so both forms validate and render identically. */
export function CandidateFields({ value, onChange, errors, disabled }: { value: Draft; onChange: (d: Draft) => void; errors: Record<string, string>; disabled?: boolean }) {
  const { t } = useI18n();
  return (
    <>
      <Field label={t.cand.givenNames} htmlFor="givenNames" error={errors["givenNames"]}>
        <Input id="givenNames" required maxLength={120} autoComplete="off" disabled={disabled} value={value.givenNames} aria-invalid={Boolean(errors["givenNames"])} onChange={(e) => onChange({ ...value, givenNames: e.target.value })} />
      </Field>
      <Field label={t.cand.familyName} htmlFor="familyName" error={errors["familyName"]}>
        <Input id="familyName" required maxLength={120} autoComplete="off" disabled={disabled} value={value.familyName} aria-invalid={Boolean(errors["familyName"])} onChange={(e) => onChange({ ...value, familyName: e.target.value })} />
      </Field>
      <Field label={t.cand.sex} htmlFor="sex" error={errors["sex"]}>
        <Select id="sex" disabled={disabled} value={value.sex} onChange={(e) => onChange({ ...value, sex: e.target.value as Sex })}>
          <option value="male">{t.common.male}</option><option value="female">{t.common.female}</option><option value="unknown">{t.common.unknown}</option>
        </Select>
      </Field>
    </>
  );
}
