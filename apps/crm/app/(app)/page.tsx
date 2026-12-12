"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { Alert, Button, Card, EmptyState, StatCard } from "@globe-bridge/ui";
import { Plus } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { LogoEditor } from "@/components/logo";
import { WorldClocks } from "@/components/world-clocks";
import { OpsCounters } from "@/components/ops-counters";
import { FinanceBlock } from "@/components/finance-block";
import { firstName, greetingPeriod } from "@/lib/clocks";
import type { CandidatePage } from "@/lib/candidates";
import type { EmployerSummary } from "@/lib/applications";

export default function Dashboard() {
  const { t, date, f, locale } = useI18n();
  const { state, can } = useAuth();
  const [hour, setHour] = useState<number | null>(null);
  useEffect(() => { setHour(new Date().getHours()); const id = setInterval(() => setHour(new Date().getHours()), 60_000); return () => clearInterval(id); }, []);
  const isOwner = state.status === "authed" && state.me.isOwner;
  const [entities, setEntities] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => { if (isOwner) api<{ items: { id: string; name: string }[] }>("/api/v1/reference/entities").then((r) => setEntities(r.items)).catch(() => setEntities([])); }, [isOwner]);
  const [data, setData] = useState<{ all: CandidatePage; male: number; female: number } | null>(null);
  const [apps, setApps] = useState<{ sum: EmployerSummary; notSubmitted: number } | null>(null);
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
    if (can("application:view")) {
      Promise.all([
        api<EmployerSummary>("/api/v1/applications/summary"),
        api<CandidatePage>("/api/v1/candidates?limit=1&applicationStatus=none"),
      ]).then(([sum, none]) => alive && setApps({ sum, notSubmitted: none.total }))
        .catch((e) => alive && setError(errorMessage(t, e)));
    }
    return () => { alive = false; };
  }, [can, t]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-sm font-medium text-gold-700" data-testid="brand-line">{t.dashx.brand}</p>
          {hour !== null && state.status === "authed" && (
            <p className="mt-1 text-lg text-slate-800" data-testid="greeting">{t.dashx.greetings[greetingPeriod(hour)]}{locale === "ar" ? "،" : ","} {firstName(state.me.displayName)}</p>
          )}
          <h1 className="text-2xl font-semibold text-navy-900">{t.dash.title}</h1>
          <p className="mt-1 max-w-2xl text-sm text-slate-600">{t.dash.subtitle}</p>
        </div>
        {can("candidate:create") && <Link href="/candidates/new"><Button><Plus className="size-4" aria-hidden />{t.dash.add}</Button></Link>}
      </div>

      {error && <Alert tone="danger">{error}</Alert>}

      <WorldClocks />
      <OpsCounters />
      <FinanceBlock />

      <section aria-label={t.dash.title} className="grid gap-4 sm:grid-cols-3">
        <StatCard label={t.dash.total} value={data?.all.total} loading={!data && !error} hint={t.dash.unitHint} href="/candidates" />
        <StatCard label={t.dash.male} value={data?.male} loading={!data && !error} hint={f(t.dash.filter, { f: t.common.male })} href="/candidates?sex=male" />
        <StatCard label={t.dash.female} value={data?.female} loading={!data && !error} hint={f(t.dash.filter, { f: t.common.female })} href="/candidates?sex=female" />
      </section>

      {can("application:view") && (
        <section aria-label={t.rec.title} className="space-y-3">
          <h2 className="text-base font-semibold text-navy-900">{t.rec.title}</h2>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <StatCard label={t.rec.dashApps} value={apps?.sum.applications} loading={!apps && !error} hint={t.rec.dashAppsHint} href="/candidates?applicationStatus=applied" />
            <StatCard label={t.rec.dashCands} value={apps?.sum.candidatesWithApplications} loading={!apps && !error} hint={t.rec.dashCandsHint} href="/candidates" />
            <StatCard label={t.rec.dashNot} value={apps?.notSubmitted} loading={!apps && !error} hint={t.rec.dashNotHint} href="/candidates?applicationStatus=none" />
            {(["waiting_review", "accepted", "rejected"] as const).map((s) => (
              <StatCard key={s} label={t.rec.statuses[s]!} value={apps?.sum.byStatus[s]} loading={!apps && !error} hint={t.rec.dashApps} href={`/candidates?applicationStatus=${s}`} />
            ))}
          </div>
        </section>
      )}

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
      {isOwner && entities.map((e) => (
        <LogoEditor key={e.id} kind="entity" id={e.id} name={e.name} canEdit title={entities.length > 1 ? `${t.lo.company} · ${e.name}` : t.lo.company} hint={t.lo.companyHint} />
      ))}
      <p className="text-xs text-slate-500">{t.dash.tz}</p>
    </div>
  );
}
