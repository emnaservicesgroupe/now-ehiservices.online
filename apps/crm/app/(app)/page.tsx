"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { Alert, Button, Card, EmptyState, StatCard } from "@globe-bridge/ui";
import { Plus } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import type { CandidatePage } from "@/lib/candidates";

export default function Dashboard() {
  const { t, date, f } = useI18n();
  const { can } = useAuth();
  const [data, setData] = useState<{ all: CandidatePage; male: number; female: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!can("candidate:view")) { setData(null); return; }
    let alive = true;
    // Three real queries; each runs under the caller's row-level security so the numbers are scope-correct.
    Promise.all([
      api<CandidatePage>("/api/v1/candidates?limit=5"),
      api<CandidatePage>("/api/v1/candidates?limit=1&sex=male"),
      api<CandidatePage>("/api/v1/candidates?limit=1&sex=female"),
    ]).then(([all, m, fm]) => alive && setData({ all, male: m.total, female: fm.total }))
      .catch((e) => alive && setError(errorMessage(t, e)));
    return () => { alive = false; };
  }, [can, t]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-navy-900">{t.dash.title}</h1>
          <p className="mt-1 max-w-2xl text-sm text-slate-600">{t.dash.subtitle}</p>
        </div>
        {can("candidate:create") && <Link href="/candidates/new"><Button><Plus className="size-4" aria-hidden />{t.dash.add}</Button></Link>}
      </div>

      {error && <Alert tone="danger">{error}</Alert>}

      <section aria-label={t.dash.title} className="grid gap-4 sm:grid-cols-3">
        <StatCard label={t.dash.total} value={data?.all.total} loading={!data && !error} hint={t.dash.unitHint} href="/candidates" />
        <StatCard label={t.dash.male} value={data?.male} loading={!data && !error} hint={f(t.dash.filter, { f: t.common.male })} href="/candidates?sex=male" />
        <StatCard label={t.dash.female} value={data?.female} loading={!data && !error} hint={f(t.dash.filter, { f: t.common.female })} href="/candidates?sex=female" />
      </section>

      <Card>
        <div className="border-b border-slate-200 px-4 py-3"><h2 className="text-base font-semibold text-navy-900">{t.dash.recent}</h2></div>
        {data && data.all.items.length === 0 ? (
          <EmptyState title={t.dash.none} body={t.dash.noneBody} />
        ) : (
          <ul className="divide-y divide-slate-100">
            {(data?.all.items ?? []).map((c) => (
              <li key={c.id}>
                <Link href={`/candidates/${c.id}`} className="flex min-h-14 items-center justify-between gap-3 px-4 py-2 hover:bg-brand-50">
                  <span className="min-w-0"><span className="block truncate text-sm font-medium text-slate-900">{c.givenNames} {c.familyName}</span><span className="ltr-iso text-xs text-slate-500">{c.fileNo}</span></span>
                  <span className="shrink-0 text-xs text-slate-500">{date(c.createdAt)}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <p className="text-xs text-slate-500">{t.dash.tz}</p>
    </div>
  );
}
