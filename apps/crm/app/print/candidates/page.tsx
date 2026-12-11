"use client";
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Alert, Skeleton } from "@globe-bridge/ui";
import { api, apiBlob } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { day } from "@/lib/prices";
import { age, countryName } from "@/lib/details";
import type { Candidate } from "@/lib/candidates";
import { PrintSheet } from "@/components/print-sheet";
import { tiranaToday } from "@/lib/spending";

const REPORT_MAX = 20;

// Candidate report for a company (item 7): up to 20 chosen candidates with photo and the facts an employer needs.
// It never prints phone numbers, e-mail addresses or passport numbers.
function Report() {
  const { t, locale } = useI18n();
  const sp = useSearchParams();
  const ids = (sp.get("ids") ?? "").split(",").filter(Boolean).slice(0, REPORT_MAX);
  const forCompany = (sp.get("for") ?? "").trim();
  const [rows, setRows] = useState<(Candidate & { photo: string | null })[] | null>(null);
  const [skipped, setSkipped] = useState(0);
  const key = ids.join(",");
  useEffect(() => {
    let urls: string[] = [];
    void (async () => {
      const out: (Candidate & { photo: string | null })[] = []; let miss = 0;
      for (const id of key.split(",").filter(Boolean)) {
        const c = await api<Candidate>(`/api/v1/candidates/${id}`).catch(() => null);
        if (!c) { miss++; continue; }
        const b = await apiBlob(`/api/v1/candidates/${id}/photo/thumb`).catch(() => null);
        const photo = b ? URL.createObjectURL(b.blob) : null;
        if (photo) urls.push(photo);
        out.push({ ...c, photo });
      }
      setRows(out); setSkipped(miss);
    })();
    return () => { urls.forEach((u) => URL.revokeObjectURL(u)); urls = []; };
  }, [key]);

  if (!ids.length) return <div className="mx-auto max-w-[210mm]"><Alert tone="warning">{t.pt.pickCandidates}</Alert></div>;
  if (!rows) return <div className="mx-auto max-w-[210mm] space-y-3" role="status" aria-label={t.common.loading}><Skeleton className="h-24" /><Skeleton className="h-64" /></div>;
  return (
    <PrintSheet title={t.pt.candidateReport} date={day(tiranaToday(), locale)}>
      <p className="text-base">{forCompany ? fmt(t.pt.reportFor, { company: forCompany, n: rows.length }) : fmt(t.pt.reportCount, { n: rows.length })}</p>
      {skipped > 0 && <p className="text-xs text-amber-800 print:hidden">{fmt(t.pt.skipped, { n: skipped })}</p>}
      <table className="w-full border-collapse text-[12px]" data-testid="report-table">
        <thead><tr className="border-b-2 border-navy-900 text-[11px] uppercase text-slate-700">
          <th className="py-1 text-start">#</th><th className="py-1 text-start">{t.pt.photo}</th><th className="py-1 text-start">{t.pt.name}</th><th className="py-1 text-start">{t.pt.sexAge}</th>
          <th className="py-1 text-start">{t.pt.nationality}</th><th className="py-1 text-start">{t.pt.profession}</th><th className="py-1 text-start">{t.pt.passportUntil}</th>
        </tr></thead>
        <tbody>
          {rows.map((c, i) => (
            <tr key={c.id} className="break-inside-avoid border-b border-slate-200 align-middle" data-testid="report-row">
              <td className="py-1.5 pe-2">{i + 1}</td>
              {/* eslint-disable-next-line @next/next/no-img-element -- private object URL */}
              <td className="py-1.5 pe-2">{c.photo ? <img src={c.photo} alt="" className="h-14 w-11 rounded object-cover" /> : <span className="inline-block h-14 w-11 rounded bg-slate-100" />}</td>
              <td className="py-1.5 pe-2"><p className="font-semibold uppercase">{c.givenNames} {c.familyName}</p><p className="font-mono text-[10px] text-slate-600" dir="ltr">{c.fileNo}</p></td>
              <td className="py-1.5 pe-2">{c.sex === "male" ? t.common.male : c.sex === "female" ? t.common.female : "—"}{age(c.dateOfBirth) !== null ? `, ${age(c.dateOfBirth)}` : ""}</td>
              <td className="py-1.5 pe-2">{c.nationality ? countryName(c.nationality, locale) : "—"}</td>
              <td className="py-1.5 pe-2">{c.profession ?? "—"}</td>
              <td className="py-1.5">{c.passportExpiry ? day(c.passportExpiry, locale) : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </PrintSheet>
  );
}

export default function Page() { return <Suspense><Report /></Suspense>; }
