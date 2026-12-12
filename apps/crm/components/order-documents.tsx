"use client";
import { useOffice } from "@/lib/office";
import { useCallback, useEffect, useState } from "react";
import { Alert, Button, StatusChip } from "@globe-bridge/ui";
import { Mail, MessageCircle } from "lucide-react";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage } from "@/lib/errors";
import { day } from "@/lib/prices";
import type { CandidateContact } from "@/lib/details";
import { mailLink, reminderText, whatsappLink, type DocStatus, type OrderDocuments as Docs } from "@/lib/required-docs";

const TONE: Record<DocStatus, "success" | "warning" | "danger" | "done"> = { received: "success", missing: "warning", rejected: "danger", expired: "danger" };

/** Logs the reminder, then opens WhatsApp or the mail app with the list ready. Nothing is sent by the CRM itself. */
export function ReminderLinks({ orderId, service, name, whatsapp, email, items, onLogged }: {
  orderId: string; service: string; name: string | null; whatsapp: string | null; email: string | null; items: string[]; onLogged?: (d: Docs) => void;
}) {
  const { t } = useI18n();
  const office = useOffice();
  const [error, setError] = useState<string | null>(null);
  const text = reminderText(t.rd.msg, name, service, items, `${office.whatsapp} · ${office.email}`);
  const wa = whatsappLink(whatsapp, text);
  const mail = mailLink(email, fmt(t.rd.msg.subject, { service }), text);
  async function log(channel: "whatsapp" | "email") {
    setError(null);
    try { onLogged?.(await api<Docs>(`/api/v1/service-orders/${orderId}/reminders`, { method: "POST", body: { channel, items } })); }
    catch (e) { setError(errorMessage(t, e)); }
  }
  if (items.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {wa ? (
        <a href={wa} target="_blank" rel="noopener noreferrer" onClick={() => void log("whatsapp")} data-testid="remind-whatsapp"
          className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-300 px-3 text-sm font-medium text-navy-800 hover:bg-slate-50">
          <MessageCircle className="size-4" aria-hidden />{t.rd.whatsapp}
        </a>
      ) : <span className="text-xs text-slate-600">{t.rd.noWhatsapp}</span>}
      {mail ? (
        <a href={mail} onClick={() => void log("email")} data-testid="remind-email"
          className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-300 px-3 text-sm font-medium text-navy-800 hover:bg-slate-50">
          <Mail className="size-4" aria-hidden />{t.rd.email}
        </a>
      ) : <span className="text-xs text-slate-600">{t.rd.noEmail}</span>}
      {error && <Alert tone="danger">{error}</Alert>}
    </div>
  );
}

/** Required documents of one service request: what is received, what is missing, hand checks and reminders. */
export function OrderDocuments({ orderId, candidateId, service, canEdit }: { orderId: string; candidateId: string; service: string; canEdit: boolean }) {
  const { t, locale } = useI18n();
  const [d, setD] = useState<Docs | null>(null);
  const [contacts, setContacts] = useState<CandidateContact[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    try { setD(await api<Docs>(`/api/v1/service-orders/${orderId}/documents`)); } catch (e) { setError(errorMessage(t, e)); }
  }, [orderId, t]);
  useEffect(() => { void load(); }, [load]);

  async function check(itemId: string, received: boolean) {
    setBusy(itemId); setError(null);
    try { setD(await api<Docs>(`/api/v1/service-orders/${orderId}/documents/${itemId}/check`, { method: "POST", body: { received } })); }
    catch (e) { setError(errorMessage(t, e)); } finally { setBusy(null); }
  }
  async function openReminder() {
    setOpen(true);
    if (contacts) return;
    try { setContacts((await api<{ contacts: CandidateContact[] }>(`/api/v1/candidates/${candidateId}/details`)).contacts); }
    catch (e) { setError(errorMessage(t, e)); setContacts([]); }
  }

  if (!d) return error ? <Alert tone="danger">{error}</Alert> : null;
  if (d.items.length === 0) return null;
  const pick = (k: "whatsapp" | "phone" | "email") => (contacts ?? []).filter((c) => c.kind === k && !c.archivedAt).sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary))[0]?.value ?? null;
  return (
    <section className="mt-3 rounded-lg bg-slate-50 p-3" data-testid="order-documents" aria-label={t.rd.title}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-semibold text-navy-900">{t.rd.title}</h4>
        {d.missing.length === 0
          ? <StatusChip tone="success">{t.rd.allReceived}</StatusChip>
          : <StatusChip tone="warning"><span data-testid="missing-count">{fmt(t.rd.missingCount, { n: String(d.missing.length) })}</span></StatusChip>}
      </div>
      <ul className="mt-2 space-y-1 text-sm">
        {d.items.map((i) => (
          <li key={i.itemId} className="flex flex-wrap items-center justify-between gap-2" data-testid="required-doc" data-status={i.status}>
            <span className="text-slate-800"><bdi>{i.label}</bdi>{i.optional && <span className="text-xs text-slate-600"> · {t.rd.optional}</span>}</span>
            <span className="flex items-center gap-2">
              <StatusChip tone={TONE[i.status]}>{t.rd.status[i.status]}</StatusChip>
              {i.docKind === null && canEdit && (
                <Button variant="ghost" loading={busy === i.itemId} onClick={() => void check(i.itemId, i.status !== "received")} data-testid="hand-check">
                  {i.status === "received" ? t.rd.unmark : t.rd.markReceived}
                </Button>
              )}
            </span>
            {i.docKind === null && i.checkedAt && <span className="w-full text-xs text-slate-600">{fmt(t.rd.checkedBy, { name: i.checkedByName ?? "—", date: day(i.checkedAt.slice(0, 10), locale) })}</span>}
          </li>
        ))}
      </ul>
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      {canEdit && d.missing.length > 0 && (
        <div className="mt-3">
          {!open ? <Button variant="secondary" onClick={() => void openReminder()} data-testid="remind">{t.rd.remind}</Button> : contacts === null ? null : (
            <div className="space-y-2">
              <p className="text-xs text-slate-600">{t.rd.remindNote}</p>
              <ReminderLinks orderId={orderId} service={service} name={null} whatsapp={pick("whatsapp") ?? pick("phone")} email={pick("email")} items={d.missing} onLogged={setD} />
            </div>
          )}
        </div>
      )}
      {d.reminders.length > 0 && (
        <ul className="mt-2 text-xs text-slate-600" data-testid="reminder-log">
          {d.reminders.slice(0, 3).map((r) => (
            <li key={r.id}>{fmt(t.rd.reminded, { channel: r.channel === "whatsapp" ? t.rd.whatsapp : t.rd.email, name: r.sentByName ?? "—", date: day(r.sentAt.slice(0, 10), locale) })}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
