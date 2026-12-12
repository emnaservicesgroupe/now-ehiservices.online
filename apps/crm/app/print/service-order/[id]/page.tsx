"use client";
import { Suspense, useEffect, useState } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { Alert, Skeleton } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage } from "@/lib/errors";
import { day, money } from "@/lib/prices";
import { countryName, type CandidateDetails } from "@/lib/details";
import type { Candidate } from "@/lib/candidates";
import type { ServiceOrder } from "@/lib/services";
import { useOffice } from "@/lib/office";
import { KV, PrintSheet, Signatures, useCompany } from "@/components/print-sheet";
import { tiranaToday } from "@/lib/spending";

// Service agreement (e.g. Work Inside Albania) and payment receipts for one service request. Every figure is the
// server's: the locked price, confirmed payments and what remains, the same as on the file and in accounting.
function OrderPrint() {
  const { t, locale } = useI18n();
  const office = useOffice();
  const { id } = useParams<{ id: string }>();
  const sp = useSearchParams();
  const doc = sp.get("doc") === "receipt" ? "receipt" : "agreement";
  const paymentId = sp.get("payment");
  const company = useCompany();
  const [o, setO] = useState<ServiceOrder | null>(null);
  const [c, setC] = useState<Candidate | null>(null);
  const [passport, setPassport] = useState<{ number: string; expiry: string; country: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      const order = await api<ServiceOrder>(`/api/v1/service-orders/${id}`);
      const cand = await api<Candidate>(`/api/v1/candidates/${order.candidateId}`);
      setO(order); setC(cand);
      if (doc === "agreement") {
        const d = await api<CandidateDetails>(`/api/v1/candidates/${order.candidateId}/details`).catch(() => null);
        const p = d?.passports.find((x) => x.isCurrent && !x.archivedAt);
        if (p) {
          let number = p.numberMasked;
          if (d?.can.revealPassportNumber) number = (await api<{ number: string }>(`/api/v1/candidates/${order.candidateId}/passports/${p.id}/number`).catch(() => ({ number }))).number;
          setPassport({ number, expiry: p.expiryDate, country: p.issuingCountry });
        }
      }
    })().catch((e) => setError(errorMessage(t, e)));
  }, [id, doc, t]);

  if (error) return <div className="mx-auto max-w-[210mm]"><Alert tone="danger">{error}</Alert></div>;
  if (!o || !c) return <div className="mx-auto max-w-[210mm] space-y-3" role="status" aria-label={t.common.loading}><Skeleton className="h-24" /><Skeleton className="h-64" /></div>;
  const name = `${c.givenNames} ${c.familyName}`.toUpperCase();
  const payer = o.payer === "agency" ? (o.agency?.name ?? t.pt.agency) : name;
  const cur = o.currency ?? "";

  if (doc === "receipt") {
    const p = o.payments.find((x) => x.id === paymentId);
    if (!p) return <div className="mx-auto max-w-[210mm]"><Alert tone="danger">{t.pt.noPayment}</Alert></div>;
    const confirmed = p.status === "confirmed";
    return (
      <PrintSheet title={t.pt.receipt} number={p.number} date={day(p.payDate, locale)}>
        {!confirmed && <p className="rounded border-2 border-red-700 p-2 text-center font-bold uppercase text-red-700" data-testid="not-confirmed">{t.pt.notConfirmed}</p>}
        <p className="text-base">{fmt(t.pt.receivedFrom, { payer })}</p>
        <p className="text-3xl font-bold text-navy-900" dir="ltr" data-testid="receipt-amount">{money(p.amount, p.currency)}</p>
        <KV rows={[
          [t.pt.forService, `${o.service.name} (${countryName(o.service.country, locale)}) · ${o.number}`],
          [t.pt.candidate, `${name} · ${c.fileNo}`],
          [t.pt.method, p.method ? t.sv.methods[p.method] : "—"],
          [t.pt.reference, p.reference ?? "—"],
          [t.pt.receivedBy, p.receivedByName ?? "—"],
          [t.pt.confirmedBy, p.confirmedByName ?? "—"],
        ]} />
        {o.priceSet && (
          <div className="rounded border border-slate-300 p-3">
            <KV rows={[
              [t.pt.agreedPrice, <span key="a" dir="ltr">{money(o.agreedPrice, cur)}</span>],
              [t.pt.paidSoFar, <span key="b" dir="ltr">{money(o.confirmedPaid, cur)}</span>],
              [t.pt.remaining, o.paidInFull ? t.pt.paidInFull : <span key="c" dir="ltr" data-testid="receipt-remaining">{money(o.remaining, cur)}</span>],
            ]} />
          </div>
        )}
        <Signatures left={t.pt.signOffice} right={t.pt.signPayer} />
      </PrintSheet>
    );
  }

  return (
    <PrintSheet title={t.pt.agreement} number={o.number} date={day(tiranaToday(), locale)}>
      <p className="text-base font-semibold text-navy-900">{o.service.name} · {countryName(o.service.country, locale)}</p>
      <section>
        <h2 className="mb-1 font-bold uppercase text-navy-900">{t.pt.parties}</h2>
        <div className="grid grid-cols-2 gap-6">
          <div><p className="text-xs uppercase text-slate-600">{t.pt.company}</p><p className="font-semibold">{company?.name}</p><p>{office.address}</p><p>{office.city}</p></div>
          <div data-testid="agreement-candidate">
            <p className="text-xs uppercase text-slate-600">{t.pt.candidate}</p><p className="font-semibold">{name}</p>
            <p>{t.pt.fileNo}: <span dir="ltr">{c.fileNo}</span></p>
            {c.dateOfBirth && <p>{t.pt.dob}: {day(c.dateOfBirth, locale)}</p>}
            {c.nationality && <p>{t.pt.nationality}: {countryName(c.nationality, locale)}</p>}
            {passport && <p>{t.pt.passport}: <span dir="ltr">{passport.number}</span> ({countryName(passport.country, locale)}, {t.pt.validUntil} {day(passport.expiry, locale)})</p>}
          </div>
        </div>
        {o.payer === "agency" && <p className="mt-2">{fmt(t.pt.paidByAgency, { agency: o.agency?.name ?? "" })}</p>}
      </section>
      <section>
        <h2 className="mb-1 font-bold uppercase text-navy-900">{t.pt.price}</h2>
        {o.priceSet ? (
          <KV rows={[
            [t.pt.agreedPrice, <span key="a" dir="ltr" data-testid="agreement-price">{money(o.agreedPrice, cur)}</span>],
            ...(o.requiredAdvance ? [[t.pt.advance, <span key="b" dir="ltr">{money(o.requiredAdvance, cur)}</span>] as [string, React.ReactNode]] : []),
            [t.pt.paidSoFar, <span key="c" dir="ltr">{money(o.confirmedPaid, cur)}</span>],
            [t.pt.remaining, o.paidInFull ? t.pt.paidInFull : <span key="d" dir="ltr" data-testid="agreement-remaining">{money(o.remaining, cur)}</span>],
          ]} />
        ) : <p className="font-semibold text-red-700">{t.pt.priceNotSet}</p>}
      </section>
      <section>
        <h2 className="mb-1 font-bold uppercase text-navy-900">{t.pt.terms}</h2>
        <ol className="list-decimal space-y-1 ps-5">{t.pt.termLines.map((l) => <li key={l}>{l}</li>)}</ol>
      </section>
      <Signatures left={fmt(t.pt.signFor, { name: company?.name ?? "" })} right={fmt(t.pt.signFor, { name })} />
    </PrintSheet>
  );
}

export default function Page() { return <Suspense><OrderPrint /></Suspense>; }
