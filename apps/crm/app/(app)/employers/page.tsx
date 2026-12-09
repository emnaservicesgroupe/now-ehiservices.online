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
import { countryName, sortedCountries, statusTone, type EmployerPage, type EmployerStatus } from "@/lib/employers";

function EmployersView() {
  const { t, f, locale } = useI18n();
  const { can } = useAuth();
  const router = useRouter();
  const path = usePathname();
  const sp = useSearchParams();
  const status = (sp.get("status") ?? "") as EmployerStatus | "";
  const country = sp.get("country") ?? "";
  const q = sp.get("q") ?? "";
  const [qInput, setQInput] = useState(q);
  const [items, setItems] = useState<EmployerPage["items"]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async (after: string | null) => {
    const my = ++seq.current;
    setLoading(true); setError(null);
    try {
      const qs = new URLSearchParams({ limit: "25", ...(status ? { status } : {}), ...(country ? { country } : {}), ...(q ? { q } : {}), ...(after ? { cursor: after } : {}) });
      const page = await api<EmployerPage>(`/api/v1/employers?${qs}`);
      if (my !== seq.current) return; // a newer request superseded this one
      setItems((prev) => (after ? [...prev, ...page.items] : page.items));
      setTotal(page.total); setCursor(page.nextCursor);
    } catch (e) {
      if (my === seq.current) setError(errorMessage(t, e));
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, [status, country, q, t]);

  useEffect(() => { void load(null); }, [load]);
  useEffect(() => { setQInput(q); }, [q]);

  const setParam = (k: string, v: string) => {
    const p = new URLSearchParams(sp.toString());
    if (v) p.set(k, v); else p.delete(k);
    router.replace(`${path}${p.size ? `?${p}` : ""}`);
  };
  const filtered = Boolean(status || country || q);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold text-navy-900">{t.emp.title}</h1><p className="mt-1 text-sm text-slate-600">{t.emp.subtitle}</p></div>
        {can("employer:create") && <Link href="/employers/new"><Button><Plus className="size-4" aria-hidden />{t.emp.add}</Button></Link>}
      </div>

      <Card className="p-3 sm:p-4">
        <form role="search" className="flex flex-col gap-3 lg:flex-row" onSubmit={(e) => { e.preventDefault(); setParam("q", qInput.trim()); }}>
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" aria-hidden />
            <Input aria-label={t.common.search} placeholder={t.emp.searchPh} value={qInput} onChange={(e) => setQInput(e.target.value)} className="ps-9" />
          </div>
          <Select aria-label={t.emp.status} value={status} onChange={(e) => setParam("status", e.target.value)} className="lg:w-44">
            <option value="">{t.emp.allStatuses}</option>
            {(["prospect", "active", "inactive"] as const).map((s) => <option key={s} value={s}>{t.emp.statuses[s]}</option>)}
          </Select>
          <Select aria-label={t.emp.country} value={country} onChange={(e) => setParam("country", e.target.value)} className="lg:w-52">
            <option value="">{t.emp.allCountries}</option>
            {sortedCountries(locale).map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
          </Select>
          <Button type="submit" variant="secondary">{t.common.search}</Button>
        </form>
        <p className="mt-3 text-sm text-slate-600" aria-live="polite">{total !== null && f(t.common.showing, { n: items.length, total })}</p>
      </Card>

      {error && <Alert tone="danger">{error} <button className="font-semibold underline" onClick={() => load(null)}>{t.common.retry}</button></Alert>}

      <Card className="overflow-hidden">
        {loading && items.length === 0 ? (
          <div className="space-y-3 p-4" role="status" aria-label={t.common.loading}>{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-10" />)}</div>
        ) : items.length === 0 && !error ? (
          <EmptyState title={filtered ? t.emp.noResults : t.emp.emptyTitle} body={filtered ? t.emp.noResultsBody : t.emp.emptyBody} />
        ) : (
          <>
            <table className="hidden w-full text-sm md:table">
              <thead className="bg-brand-50 text-start text-xs uppercase tracking-wide text-slate-600">
                <tr>{[t.emp.name, t.emp.country, t.emp.industry, t.emp.status, t.emp.contacts].map((h) => <th key={h} scope="col" className="px-4 py-3 text-start font-semibold">{h}</th>)}</tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {items.map((e) => (
                  <tr key={e.id} className="hover:bg-brand-50/60">
                    <td className="px-4 py-3"><Link href={`/employers/${e.id}`} dir="auto" className="font-medium text-navy-900 underline-offset-2 hover:underline">{e.name}</Link></td>
                    <td className="px-4 py-3 text-slate-700">{countryName(e.country, locale)}{e.city ? ` · ${e.city}` : ""}</td>
                    <td className="px-4 py-3 text-slate-700">{e.industry ?? t.common.none}</td>
                    <td className="px-4 py-3"><StatusChip tone={statusTone(e.status)}>{t.emp.statuses[e.status]}</StatusChip></td>
                    <td className="px-4 py-3 text-slate-700">{e.contactCount ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ul className="divide-y divide-slate-100 md:hidden">
              {items.map((e) => (
                <li key={e.id}>
                  <Link href={`/employers/${e.id}`} className="block px-4 py-3 active:bg-brand-50">
                    <span className="flex items-center justify-between gap-2"><span dir="auto" className="font-medium text-navy-900">{e.name}</span><StatusChip tone={statusTone(e.status)}>{t.emp.statuses[e.status]}</StatusChip></span>
                    <span className="mt-0.5 block text-xs text-slate-600">{countryName(e.country, locale)}{e.city ? ` · ${e.city}` : ""}{e.industry ? ` · ${e.industry}` : ""}</span>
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

export default function EmployersPage() {
  return <Suspense><EmployersView /></Suspense>;
}
