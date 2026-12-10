"use client";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Alert, Button, Card, EmptyState, Input, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { Plus, Search } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import type { CandidatePage, Sex } from "@/lib/candidates";
import { STATUS_TONE, type ApplicationStatus } from "@/lib/applications";

const STATUSES = Object.keys(STATUS_TONE) as ApplicationStatus[];

function CandidatesView() {
  const { t, date, f } = useI18n();
  const { can } = useAuth();
  const router = useRouter();
  const path = usePathname();
  const sp = useSearchParams();
  const sex = (sp.get("sex") ?? "") as Sex | "";
  const q = sp.get("q") ?? "";
  const appStatus = sp.get("applicationStatus") ?? "";
  const [qInput, setQInput] = useState(q);
  const [items, setItems] = useState<CandidatePage["items"]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async (after: string | null) => {
    const my = ++seq.current;
    setLoading(true); setError(null);
    try {
      const qs = new URLSearchParams({ limit: "25", ...(sex ? { sex } : {}), ...(q ? { q } : {}), ...(appStatus ? { applicationStatus: appStatus } : {}), ...(after ? { cursor: after } : {}) });
      const page = await api<CandidatePage>(`/api/v1/candidates?${qs}`);
      if (my !== seq.current) return; // a newer request superseded this one
      setItems((prev) => (after ? [...prev, ...page.items] : page.items));
      setTotal(page.total); setCursor(page.nextCursor);
    } catch (e) {
      if (my === seq.current) setError(errorMessage(t, e));
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, [sex, q, appStatus, t]);

  useEffect(() => { void load(null); }, [load]);
  useEffect(() => { setQInput(q); }, [q]);

  const setParam = (k: string, v: string) => {
    const p = new URLSearchParams(sp.toString());
    if (v) p.set(k, v); else p.delete(k);
    router.replace(`${path}${p.size ? `?${p}` : ""}`);
  };
  const filtered = Boolean(sex || q || appStatus);
  const showApps = can("application:view");
  const employerChip = (c: CandidatePage["items"][number]) => {
    const a = c.employerApplication;
    return a ? (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <StatusChip tone={STATUS_TONE[a.status]}>{t.rec.statuses[a.status] ?? a.status}</StatusChip>
        <span className="text-xs text-slate-600">{a.employerName}{a.count > 1 ? ` · ${f(t.rec.severalApps, { n: a.count })}` : ""}</span>
      </span>
    ) : <span className="text-xs text-slate-500">{t.rec.noEmployerStatus}</span>;
  };
  const sexLabel = (s: Sex) => (s === "male" ? t.common.male : s === "female" ? t.common.female : t.common.unknown);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold text-navy-900">{t.cand.title}</h1><p className="mt-1 text-sm text-slate-600">{t.cand.scopeNote}</p></div>
        {can("candidate:create") && <Link href="/candidates/new"><Button><Plus className="size-4" aria-hidden />{t.cand.add}</Button></Link>}
      </div>

      <Card className="p-3 sm:p-4">
        <form role="search" className="flex flex-col gap-3 sm:flex-row" onSubmit={(e) => { e.preventDefault(); setParam("q", qInput.trim()); }}>
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" aria-hidden />
            <Input aria-label={t.common.search} placeholder={t.cand.searchPh} value={qInput} onChange={(e) => setQInput(e.target.value)} className="ps-9" />
          </div>
          <Select aria-label={t.cand.sex} value={sex} onChange={(e) => setParam("sex", e.target.value)} className="sm:w-44">
            <option value="">{t.common.all}</option><option value="male">{t.common.male}</option><option value="female">{t.common.female}</option>
          </Select>
          {showApps && (
            <Select aria-label={t.rec.filterStatus} value={appStatus} onChange={(e) => setParam("applicationStatus", e.target.value)} className="sm:w-60">
              <option value="">{t.rec.filterStatus}: {t.rec.allStatuses}</option>
              <option value="none">{t.rec.noEmployerStatus}</option>
              {STATUSES.map((s) => <option key={s} value={s}>{t.rec.statuses[s]}</option>)}
            </Select>
          )}
          <Button type="submit" variant="secondary">{t.common.search}</Button>
        </form>
        <p className="mt-3 text-sm text-slate-600" aria-live="polite">{total !== null && f(t.common.showing, { n: items.length, total })}</p>
      </Card>

      {error && <Alert tone="danger">{error} <button className="font-semibold underline" onClick={() => load(null)}>{t.common.retry}</button></Alert>}

      <Card className="overflow-hidden">
        {loading && items.length === 0 ? (
          <div className="space-y-3 p-4" role="status" aria-label={t.common.loading}>{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-10" />)}</div>
        ) : items.length === 0 && !error ? (
          <EmptyState title={filtered ? t.cand.noResults : t.cand.emptyTitle} body={filtered ? t.cand.noResultsBody : t.cand.emptyBody} />
        ) : (
          <>
            {/* >= md: table. < md: cards (docs/06 §4) */}
            <table className="hidden w-full text-sm md:table">
              <thead className="bg-brand-50 text-start text-xs uppercase tracking-wide text-slate-600">
                <tr>{[t.cand.fileNo, t.cand.name, t.cand.sex, ...(showApps ? [t.rec.colEmployer] : []), t.cand.created].map((h) => <th key={h} scope="col" className="px-4 py-3 text-start font-semibold">{h}</th>)}</tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {items.map((c) => (
                  <tr key={c.id} className="hover:bg-brand-50/60">
                    <td className="px-4 py-3"><span className="ltr-iso font-mono text-xs">{c.fileNo}</span></td>
                    <td className="px-4 py-3"><Link href={`/candidates/${c.id}`} className="font-medium text-navy-900 underline-offset-2 hover:underline">{c.givenNames} {c.familyName}</Link></td>
                    <td className="px-4 py-3 text-slate-700">{sexLabel(c.sex)}</td>
                    {showApps && <td className="px-4 py-3">{employerChip(c)}</td>}
                    <td className="px-4 py-3 text-slate-600">{date(c.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ul className="divide-y divide-slate-100 md:hidden">
              {items.map((c) => (
                <li key={c.id}>
                  <Link href={`/candidates/${c.id}`} className="block px-4 py-3 active:bg-brand-50">
                    <span className="block font-medium text-navy-900">{c.givenNames} {c.familyName}</span>
                    <span className="mt-0.5 flex items-center justify-between text-xs text-slate-600"><span className="ltr-iso font-mono">{c.fileNo}</span><span>{sexLabel(c.sex)}</span></span>
                    {showApps && <span className="mt-2 block">{employerChip(c)}</span>}
                  </Link>
                </li>
              ))}
            </ul>
          </>
        )}
        {cursor && <div className="border-t border-slate-100 p-3 text-center"><Button variant="secondary" loading={loading} onClick={() => load(cursor)}>{t.common.loadMore}</Button></div>}
      </Card>
    </div>
  );
}

export default function CandidatesPage() {
  return <Suspense><CandidatesView /></Suspense>;
}
