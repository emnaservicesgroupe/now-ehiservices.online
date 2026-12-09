"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Alert, Button, Card, Field, Select } from "@globe-bridge/ui";
import { ArrowLeft } from "lucide-react";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { CandidateFields, type Draft } from "@/components/candidate-fields";
import type { Candidate, Entity } from "@/lib/candidates";

export default function NewCandidate() {
  const { t } = useI18n();
  const router = useRouter();
  const [entities, setEntities] = useState<Entity[] | null>(null);
  const [entityId, setEntityId] = useState("");
  const [draft, setDraft] = useState<Draft>({ givenNames: "", familyName: "", sex: "unknown" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // One key per form session: a double-click or a network retry can never create two candidates.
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
      const c = await api<Candidate>("/api/v1/candidates", {
        method: "POST", idempotencyKey: idemKey.current,
        body: { legalEntityId: entityId, givenNames: draft.givenNames, familyName: draft.familyName, sex: draft.sex },
      });
      router.replace(`/candidates/${c.id}?created=1`);
    } catch (err) {
      setError(errorMessage(t, err)); setErrors(fieldErrors(err));
      // A request that failed validation was never stored, so a corrected retry may use a fresh key.
      if (Object.keys(fieldErrors(err)).length) idemKey.current = crypto.randomUUID();
    } finally { setBusy(false); }
  }

  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <Link href="/candidates" className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-navy-900 hover:underline"><ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden />{t.common.back}</Link>
      <h1 className="text-2xl font-semibold text-navy-900">{t.cand.newTitle}</h1>
      <Card className="p-4 sm:p-6">
        <form onSubmit={submit} className="space-y-4" noValidate>
          {error && <Alert tone="danger">{error}</Alert>}
          <Field label={t.cand.entity} htmlFor="entity" error={errors["legalEntityId"]}>
            <Select id="entity" required value={entityId} onChange={(e) => setEntityId(e.target.value)} disabled={!entities}>
              <option value="" disabled>{entities ? "—" : t.common.loading}</option>
              {entities?.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </Select>
          </Field>
          <CandidateFields value={draft} onChange={setDraft} errors={errors} />
          <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
            <Link href="/candidates"><Button variant="ghost" className="w-full sm:w-auto">{t.common.cancel}</Button></Link>
            <Button type="submit" loading={busy} disabled={!entityId} className="w-full sm:w-auto">{t.cand.create}</Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
