"use client";
import Link from "next/link";
import { useCallback, useEffect, useId, useState } from "react";
import { Alert, Card, EmptyState, Field, Select, Skeleton } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage } from "@/lib/errors";
import { day } from "@/lib/prices";
import type { Service } from "@/lib/services";
import type { MissingRow } from "@/lib/required-docs";
import { ReminderLinks } from "@/components/order-documents";

type Entity = { id: string; name: string };
const DAY = 86_400_000;

/** Every open service request that still misses documents, with one-click WhatsApp / e-mail reminders. */
export default function MissingDocumentsPage() {
  const { t, locale } = useI18n();
  const uid = useId();
  const [entities, setEntities] = useState<Entity[]>([]);
  const [entityId, setEntityId] = useState("");
  const [services, setServices] = useState<Service[]>([]);
  const [serviceId, setServiceId] = useState("");
  const [due, setDue] = useState(false);
  const [rows, setRows] = useState<MissingRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ items: Entity[] }>("/api/v1/reference/entities").then((e) => { setEntities(e.items); setEntityId((x) => x || e.items[0]?.id || ""); })
      .catch((err) => setError(errorMessage(t, err)));
  }, [t]);
  useEffect(() => {
    if (!entityId) return;
    api<{ items: Service[] }>(`/api/v1/services?legalEntityId=${entityId}`).then((r) => setServices(r.items)).catch(() => setServices([]));
  }, [entityId]);
  const load = useCallback(async () => {
    if (!entityId) return;
    try { setRows((await api<{ items: MissingRow[] }>(`/api/v1/missing-documents?legalEntityId=${entityId}${serviceId ? `&serviceId=${serviceId}` : ""}`)).items); }
    catch (e) { setError(errorMessage(t, e)); setRows([]); }
  }, [entityId, serviceId, t]);
  useEffect(() => { void load(); }, [load]);

  const now = Date.now();
  const shown = (rows ?? []).filter((r) => !due || !r.lastReminderAt || now - new Date(r.lastReminderAt).getTime() > 3 * DAY);
  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <header>
        <h1 className="text-2xl font-semibold text-navy-900">{t.rd.pageTitle}</h1>
        <p className="mt-1 max-w-2xl text-sm text-slate-700">{t.rd.pageIntro}</p>
      </header>
      {error && <Alert tone="danger">{error}</Alert>}
      <div className="flex flex-wrap items-end gap-4">
        {entities.length > 1 && (
          <Field label={t.ag.entity} htmlFor={`${uid}-e`}><Select id={`${uid}-e`} value={entityId} onChange={(e) => setEntityId(e.target.value)}>{entities.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select></Field>
        )}
        <Field label={t.sv.service} htmlFor={`${uid}-s`}>
          <Select id={`${uid}-s`} value={serviceId} onChange={(e) => setServiceId(e.target.value)} data-testid="missing-service">
            <option value="">{t.rd.allServices}</option>
            {services.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
        </Field>
        <label className="flex min-h-11 items-center gap-2 text-sm text-slate-800">
          <input type="checkbox" className="size-4" checked={due} onChange={(e) => setDue(e.target.checked)} />{t.rd.onlyDue}
        </label>
      </div>
      {rows === null && !error ? <Skeleton className="h-24" /> : shown.length === 0 ? (
        <EmptyState title={t.rd.emptyTitle} body={t.rd.emptyBody} />
      ) : (
        <Card className="p-0">
          <p className="px-4 pt-3 text-sm text-slate-700" data-testid="missing-total">{fmt(t.rd.total, { n: String(shown.length) })}</p>
          <ul className="divide-y divide-slate-100">
            {shown.map((r) => (
              <li key={r.orderId} className="space-y-2 px-4 py-3" data-testid="missing-row">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="font-semibold text-navy-900">
                    <Link href={`/candidates/${r.candidateId}`} className="underline"><bdi>{r.candidateName}</bdi></Link>
                    {r.fileNo && <span className="ms-2 text-xs font-normal text-slate-600" dir="ltr">{r.fileNo}</span>}
                  </p>
                  <p className="text-sm text-slate-700"><bdi>{r.serviceName}</bdi> · <span dir="ltr">{r.orderNumber}</span></p>
                </div>
                <p className="text-sm text-slate-800" data-testid="missing-items">{t.rd.stillMissing} <bdi>{r.missing.join(", ")}</bdi></p>
                <p className="text-xs text-slate-600">{r.lastReminderAt ? fmt(t.rd.lastReminder, { date: day(r.lastReminderAt.slice(0, 10), locale) }) : t.rd.neverReminded}</p>
                <ReminderLinks orderId={r.orderId} service={r.serviceName} name={r.candidateName} whatsapp={r.whatsapp} email={r.email} items={r.missing}
                  onLogged={() => setRows((all) => (all ?? []).map((x) => (x.orderId === r.orderId ? { ...x, lastReminderAt: new Date().toISOString() } : x)))} />
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
