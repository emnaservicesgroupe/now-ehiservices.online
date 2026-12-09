"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Alert, Button, Card, Field, Select } from "@globe-bridge/ui";
import { ArrowLeft } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { EmployerFields, emptyEmployer, type EmployerDraft } from "@/components/employer-fields";
import type { Entity } from "@/lib/candidates";
import type { Employer } from "@/lib/employers";

export default function NewEmployer() {
  const { t } = useI18n();
  const router = useRouter();
  const [entities, setEntities] = useState<Entity[] | null>(null);
  const [entityId, setEntityId] = useState("");
  const [draft, setDraft] = useState<EmployerDraft>(emptyEmployer);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // One key per form session: a double-click or a network retry can never create two employers.
  const idemKey = useRef(crypto.randomUUID());

  useEffect(() => {
    api<{ items: Entity[] }>("/api/v1/reference/entities").then((r) => {
      setEntities(r.items);
      if (r.items.length === 1) setEntityId(r.items[0]!.id);
    }).catch((e) => setError(errorMessage(t, e)));
  }, [t]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setErrors({});
    try {
      const x = await api<Employer>("/api/v1/employers", { method: "POST", idempotencyKey: idemKey.current, body: { legalEntityId: entityId, ...draft } });
      router.replace(`/employers/${x.id}?created=1`);
    } catch (err) {
      const fe = fieldErrors(err);
      if (err instanceof ApiError && err.code === "conflict.duplicate") fe["name"] = t.emp.duplicateHint;
      setError(errorMessage(t, err)); setErrors(fe);
      // A refused request (validation or duplicate) was never stored, so a corrected retry may use a fresh key.
      if (err instanceof ApiError && (err.status === 422 || err.status === 409)) idemKey.current = crypto.randomUUID();
    } finally { setBusy(false); }
  }

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <Link href="/employers" className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-navy-900 hover:underline"><ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden />{t.common.back}</Link>
      <h1 className="text-2xl font-semibold text-navy-900">{t.emp.newTitle}</h1>
      <Card className="p-4 sm:p-6">
        <form onSubmit={submit} className="space-y-4" noValidate>
          {error && <Alert tone="danger">{error}</Alert>}
          {entities && entities.length > 1 && (
            <Field label={t.emp.entity} htmlFor="entity" error={errors["legalEntityId"]}>
              <Select id="entity" required value={entityId} onChange={(e) => setEntityId(e.target.value)}>
                <option value="" disabled>—</option>
                {entities.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </Select>
            </Field>
          )}
          <EmployerFields value={draft} onChange={setDraft} errors={errors} />
          <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
            <Link href="/employers"><Button variant="ghost" className="w-full sm:w-auto">{t.common.cancel}</Button></Link>
            <Button type="submit" loading={busy} disabled={!entityId} className="w-full sm:w-auto">{t.emp.create}</Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
