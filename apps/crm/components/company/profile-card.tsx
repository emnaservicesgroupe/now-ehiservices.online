"use client";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { Alert, Button, Card, Field, Input, Skeleton } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { patch } from "@/lib/patch";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";

type Profile = {
  legalName: string | null; registrationNo: string | null; taxNo: string | null; address: string | null; city: string | null; email: string | null;
  phone: string | null; whatsapp: string | null; website: string | null; version: number;
};
const FIELDS = ["legalName", "registrationNo", "taxNo", "address", "city", "email", "phone", "whatsapp", "website"] as const;
type Form = Record<(typeof FIELDS)[number], string>;
const blank: Form = { legalName: "", registrationNo: "", taxNo: "", address: "", city: "", email: "", phone: "", whatsapp: "", website: "" };

// The company's own details. Every field starts empty: nothing is invented, and a line left empty keeps the standard office line.
export function ProfileCard({ entityId }: { entityId: string }) {
  const { t } = useI18n();
  const uid = useId();
  const [form, setForm] = useState<Form>(blank);
  const [version, setVersion] = useState<number | null>(null);
  const [entityName, setEntityName] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api<{ entityName: string | null; profile: Profile | null }>(`/api/v1/company-profile?legalEntityId=${entityId}`);
      setEntityName(r.entityName ?? "");
      setVersion(r.profile?.version ?? 0);
      setForm(r.profile ? Object.fromEntries(FIELDS.map((k) => [k, r.profile![k] ?? ""])) as Form : blank);
    } catch (e) { setError(errorMessage(t, e)); setVersion(0); }
  }, [entityId, t]);
  useEffect(() => { void load(); }, [load]);

  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null); setErrors({}); setOk(null);
    try {
      await api("/api/v1/company-profile", { method: "PUT", body: { legalEntityId: entityId, version, ...Object.fromEntries(FIELDS.map((k) => [k, form[k].trim()])) } });
      setOk(t.cmp.saved); await load();
    } catch (err) { setError(errorMessage(t, err)); setErrors(fieldErrors(err)); } finally { setBusy(false); }
  }
  const field = (k: (typeof FIELDS)[number], label: string, dir?: "ltr") => (
    <Field label={label} htmlFor={`${uid}-${k}`} error={errors[k]}>
      <Input id={`${uid}-${k}`} value={form[k]} {...(dir ? { dir } : {})} onChange={(e) => setForm(patch({ [k]: e.target.value } as Partial<Form>))} />
    </Field>
  );

  return (
    <Card className="p-4 sm:p-6">
      <h2 className="text-base font-semibold text-navy-900">{t.cmp.profile}{entityName ? <> · <bdi>{entityName}</bdi></> : null}</h2>
      <p className="mt-1 text-sm text-slate-600">{t.cmp.profileHint}</p>
      {error && <div className="mt-3"><Alert tone="danger">{error}</Alert></div>}
      {ok && <div className="mt-3" aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {version === null ? <div className="mt-4 space-y-3" role="status" aria-label={t.common.loading}><Skeleton className="h-10" /><Skeleton className="h-10" /></div> : (
        <form className="mt-3 grid gap-3 sm:grid-cols-2" onSubmit={save} noValidate aria-label={t.cmp.profile}>
          {field("legalName", t.cmp.legalName)}
          {field("registrationNo", t.cmp.registrationNo, "ltr")}
          {field("taxNo", t.cmp.taxNo, "ltr")}
          {field("address", t.cmp.address)}
          {field("city", t.cmp.city)}
          {field("email", t.cmp.email, "ltr")}
          {field("phone", t.cmp.phone, "ltr")}
          {field("whatsapp", t.cmp.whatsapp, "ltr")}
          {field("website", t.cmp.website, "ltr")}
          <div className="flex items-end"><Button type="submit" loading={busy}>{t.cmp.save}</Button></div>
        </form>
      )}
    </Card>
  );
}
