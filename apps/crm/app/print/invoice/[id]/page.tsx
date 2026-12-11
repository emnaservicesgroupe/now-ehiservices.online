"use client";
import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { Alert, Skeleton } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { day, money } from "@/lib/prices";
import type { FinanceDocument } from "@/lib/finance";
import { KV, PrintSheet } from "@/components/print-sheet";

// Invoice / credit note / supplier bill print. Only a posted document is final; anything else prints marked as a draft.
export default function InvoicePrint() {
  const { t, locale } = useI18n();
  const { id } = useParams<{ id: string }>();
  const [d, setD] = useState<FinanceDocument | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { api<FinanceDocument>(`/api/v1/finance/documents/${id}`).then(setD).catch((e) => setError(errorMessage(t, e))); }, [id, t]);
  if (error) return <div className="mx-auto max-w-[210mm]"><Alert tone="danger">{error}</Alert></div>;
  if (!d) return <div className="mx-auto max-w-[210mm] space-y-3" role="status" aria-label={t.common.loading}><Skeleton className="h-24" /><Skeleton className="h-64" /></div>;
  const final = d.status === "posted";
  return (
    <PrintSheet title={t.pt.kinds[d.kind]} number={d.number} date={day(d.docDate, locale)}>
      {!final && <p className="rounded border-2 border-red-700 p-2 text-center font-bold uppercase text-red-700" data-testid="not-final">{t.pt.draft}</p>}
      <div className="grid grid-cols-2 gap-6">
        <div><p className="text-xs uppercase text-slate-600">{d.side === "receivable" ? t.pt.billTo : t.pt.from}</p><p className="text-base font-semibold" data-testid="invoice-party">{d.party.name ?? "—"}</p></div>
        <KV rows={[[t.pt.date, day(d.docDate, locale)], ...(d.dueDate ? [[t.pt.due, day(d.dueDate, locale)] as [string, React.ReactNode]] : []), ...(d.externalRef ? [[t.pt.reference, d.externalRef] as [string, React.ReactNode]] : [])]} />
      </div>
      {d.memo && <p>{d.memo}</p>}
      <table className="w-full border-collapse">
        <thead><tr className="border-b-2 border-navy-900 text-xs uppercase text-slate-700"><th className="py-1 text-start">#</th><th className="py-1 text-start">{t.pt.description}</th><th className="py-1 text-end">{t.pt.amount}</th></tr></thead>
        <tbody>{(d.lines ?? []).map((l) => <tr key={l.id} className="border-b border-slate-200"><td className="py-1.5">{l.lineNo}</td><td className="py-1.5">{l.description}</td><td className="py-1.5 text-end" dir="ltr">{money(l.amount, d.currency)}</td></tr>)}</tbody>
        <tfoot>
          <tr><td /><td className="pt-2 text-end font-bold">{t.pt.total}</td><td className="pt-2 text-end text-base font-bold" dir="ltr" data-testid="invoice-total">{money(d.total, d.currency)}</td></tr>
          {final && <tr><td /><td className="text-end text-slate-700">{t.pt.open}</td><td className="text-end" dir="ltr">{money(d.openAmount, d.currency)}</td></tr>}
        </tfoot>
      </table>
    </PrintSheet>
  );
}
