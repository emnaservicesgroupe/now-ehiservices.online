"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { Alert, Card, EmptyState, Skeleton } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";

type Interview = { id: string; requestId: string; startsAt: string; timezone: string; method: string; state: string; candidate: { id: string; fileNo: string; name: string }; employer: { id: string; name: string } };

/** The list behind the dashboard's "Interviews pending": the same endpoint and filter the number comes from. */
export default function InterviewsPage() {
  const { t, date } = useI18n();
  const [items, setItems] = useState<Interview[] | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ items: Interview[]; total: number }>("/api/v1/interviews?scope=upcoming&limit=100").then((r) => { setItems(r.items); setTotal(r.total); }).catch((e) => { setError(errorMessage(t, e)); setItems([]); });
  }, [t]);
  return (
    <div className="space-y-4">
      <div><h1 className="text-2xl font-semibold text-navy-900">{t.intv.title}</h1><p className="mt-1 max-w-2xl text-sm text-slate-600">{t.intv.subtitle}</p></div>
      {error && <Alert tone="danger">{error}</Alert>}
      {items === null ? <Skeleton className="h-24" /> : items.length === 0 && !error ? <Card><EmptyState title={t.intv.empty} /></Card> : (
        <Card>
          <p className="border-b border-slate-200 px-4 py-2 text-sm text-slate-600" data-testid="interviews-total">{total}</p>
          <ul className="divide-y divide-slate-200">
            {items.map((i) => (
              <li key={i.id} className="flex flex-wrap items-center gap-x-6 gap-y-1 px-4 py-3 text-sm" data-testid="interview-row">
                <span className="font-medium text-slate-900">{date(i.startsAt)}</span>
                <Link href={`/candidates/${i.candidate.id}`} className="text-navy-900 underline underline-offset-2">{i.candidate.name} <span className="text-slate-600" dir="ltr">{i.candidate.fileNo}</span></Link>
                <span>{t.intv.employer}: {i.employer.name}</span>
                <span>{t.intv.state}: {t.intv.states[i.state] ?? i.state}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
