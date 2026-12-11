"use client";
import { flagEmoji } from "@/lib/flags";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Alert, Button, Card, EmptyState, Input, Select, Skeleton, StatusChip, cn } from "@globe-bridge/ui";
import { LayoutGrid, Plus, Rows3, Search } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { passportState, type Candidate, type CandidatePage, type Sex } from "@/lib/candidates";
import { STATUS_TONE, type ApplicationStatus } from "@/lib/applications";
import { CandidateAvatar } from "@/components/candidate-avatar";
import { DESTINATION_CODES, NATIONALITIES } from "@/components/candidate-fields";
import { readList, rememberList } from "@/lib/list-return";

const STATUSES = Object.keys(STATUS_TONE) as ApplicationStatus[];
type View = "cards" | "table";
const VIEW_KEY = "gb.candidates.view";

function CandidatesView() {
  const { t, date, f } = useI18n();
  const { can } = useAuth();
  const router = useRouter();
  const path = usePathname();
  const sp = useSearchParams();
  const sex = (sp.get("sex") ?? "") as Sex | "";
  const q = sp.get("q") ?? "";
  const appStatus = sp.get("applicationStatus") ?? "";
  const nationality = sp.get("nationality") ?? "";
  const destination = sp.get("destinationCountry") ?? "";
  const profession = sp.get("profession") ?? "";
  const passport = sp.get("passport") ?? "";
  const [qInput, setQInput] = useState(q);
  const [profInput, setProfInput] = useState(profession);
  const [items, setItems] = useState<CandidatePage["items"]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [sexCounts, setSexCounts] = useState<CandidatePage["sexCounts"] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const currentUrl = `${path}${sp.size ? `?${sp}` : ""}`;
  // Coming back from a file opened from this same list: reload as many rows as were shown, then restore the scroll.
  const restore = useRef<{ loaded: number; scrollY: number } | null>(null);
  useEffect(() => {
    const r = readList();
    if (r && r.url === currentUrl) restore.current = { loaded: r.loaded, scrollY: r.scrollY };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Cards are the default; the person's last choice is remembered on this device, and ?view=table|cards (a shared link) wins.
  const [pref, setPref] = useState<View>("cards");
  useEffect(() => { try { const v = localStorage.getItem(VIEW_KEY); if (v === "table" || v === "cards") setPref(v); } catch { /* storage blocked: keep the default */ } }, []);
  const param = sp.get("view");
  const view: View = param === "table" || param === "cards" ? param : pref;
  const chooseView = (v: View) => {
    setPref(v);
    try { localStorage.setItem(VIEW_KEY, v); } catch { /* ignore */ }
    if (param) { const p = new URLSearchParams(sp.toString()); p.delete("view"); router.replace(`${path}${p.size ? `?${p}` : ""}`); }
  };

  const load = useCallback(async (after: string | null) => {
    const my = ++seq.current;
    setLoading(true); setError(null);
    try {
      const qs = new URLSearchParams({ limit: "25", ...(sex ? { sex } : {}), ...(q ? { q } : {}), ...(appStatus ? { applicationStatus: appStatus } : {}), ...(nationality ? { nationality } : {}), ...(destination ? { destinationCountry: destination } : {}), ...(profession ? { profession } : {}), ...(passport ? { passport } : {}), ...(after ? { cursor: after } : {}) });
      let page = await api<CandidatePage>(`/api/v1/candidates?${qs}`);
      if (my !== seq.current) return; // a newer request superseded this one
      let rows = page.items;
      const back = after ? null : restore.current;
      restore.current = null;
      while (back && rows.length < back.loaded && page.nextCursor) {
        qs.set("cursor", page.nextCursor);
        page = await api<CandidatePage>(`/api/v1/candidates?${qs}`);
        if (my !== seq.current) return;
        rows = [...rows, ...page.items];
      }
      setItems((prev) => (after ? [...prev, ...rows] : rows));
      setTotal(page.total); setSexCounts(page.sexCounts); setCursor(page.nextCursor);
      if (back) requestAnimationFrame(() => requestAnimationFrame(() => window.scrollTo(0, back.scrollY)));
    } catch (e) {
      if (my === seq.current) setError(errorMessage(t, e));
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, [sex, q, appStatus, nationality, destination, profession, passport, t]);

  useEffect(() => { void load(null); }, [load]);
  useEffect(() => { setQInput(q); }, [q]);
  useEffect(() => { setProfInput(profession); }, [profession]);

  const setParams = (changes: Record<string, string>) => {
    const p = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(changes)) { if (v) p.set(k, v); else p.delete(k); }
    router.replace(`${path}${p.size ? `?${p}` : ""}`);
  };
  const setParam = (k: string, v: string) => setParams({ [k]: v });
  // Opening a file remembers this list for "Back to results" and previous/next on the file.
  const remember = () => rememberList({ url: currentUrl, ids: items.map((c) => c.id), loaded: items.length, scrollY: window.scrollY });
  const withCount = (label: string, n: number | undefined) => (sexCounts && n !== undefined ? `${label} (${n})` : label);
  const filtered = Boolean(sex || q || appStatus || nationality || destination || profession || passport);
  const byName = (codes: readonly string[]) => [...codes].sort((a, b) => (t.person.countries[a] ?? a).localeCompare(t.person.countries[b] ?? b));
  const passportChip = (c: Candidate) => {
    const st = passportState(c.passportExpiry);
    if (st === "expired") return <StatusChip tone="danger">{t.person.passportExpired}</StatusChip>;
    if (st === "soon") return <StatusChip tone="attention">{t.person.passportSoon}</StatusChip>;
    return null;
  };
  const showApps = can("application:view");
  const sexLabel = (s: Sex) => (s === "male" ? t.common.male : s === "female" ? t.common.female : t.common.unknown);
  const fullName = (c: Candidate) => `${c.givenNames} ${c.familyName}`;
  const country = (c: Candidate) => (c.destinationCountry ? (t.person.countries[c.destinationCountry] ?? c.destinationCountry) : null);
  const employerChip = (c: Candidate) => {
    const a = c.employerApplication;
    return a ? (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <StatusChip tone={STATUS_TONE[a.status]}>{t.rec.statuses[a.status] ?? a.status}</StatusChip>
        <span className="text-xs text-slate-600">{a.employerName}{a.count > 1 ? ` · ${f(t.rec.severalApps, { n: a.count })}` : ""}</span>
      </span>
    ) : <StatusChip tone="neutral">{t.rec.noEmployerStatus}</StatusChip>;
  };

  const toggle = (v: View, label: string, Icon: typeof LayoutGrid) => (
    <button
      type="button" aria-pressed={view === v} onClick={() => chooseView(v)}
      className={cn("inline-flex min-h-11 items-center gap-2 px-4 text-sm font-medium first:rounded-s-md last:rounded-e-md",
        view === v ? "bg-navy-900 text-white" : "bg-white text-navy-900 hover:bg-brand-50")}
    >
      <Icon className="size-4" aria-hidden />{label}
    </button>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold text-navy-900">{t.cand.title}</h1><p className="mt-1 text-sm text-slate-600">{t.cand.scopeNote}</p></div>
        {can("candidate:create") && <Link href="/candidates/new"><Button><Plus className="size-4" aria-hidden />{t.cand.add}</Button></Link>}
      </div>

      <Card className="p-3 sm:p-4">
        <form role="search" className="flex flex-col gap-3 sm:flex-row" onSubmit={(e) => { e.preventDefault(); setParams({ q: qInput.trim(), profession: profInput.trim() }); }}>
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" aria-hidden />
            <Input aria-label={t.common.search} placeholder={t.cand.searchPh} value={qInput} onChange={(e) => setQInput(e.target.value)} className="ps-9" />
          </div>
          <Select aria-label={t.cand.sex} value={sex} onChange={(e) => setParam("sex", e.target.value)} className="sm:w-44">
            <option value="">{withCount(t.common.all, sexCounts?.all)}</option>
            <option value="male">{withCount(t.common.male, sexCounts?.male)}</option>
            <option value="female">{withCount(t.common.female, sexCounts?.female)}</option>
            <option value="unknown">{withCount(t.common.unknown, sexCounts?.unknown)}</option>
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
        <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <Select aria-label={t.cand.filterNationality} value={nationality} onChange={(e) => setParam("nationality", e.target.value)}>
            <option value="">{t.cand.filterNationality}: {t.cand.any}</option>
            {byName(NATIONALITIES).map((c) => <option key={c} value={c}>{t.person.countries[c]}</option>)}
          </Select>
          <Select aria-label={t.cand.filterDestination} value={destination} onChange={(e) => setParam("destinationCountry", e.target.value)}>
            <option value="">{t.cand.filterDestination}: {t.cand.any}</option>
            {byName(DESTINATION_CODES).map((c) => <option key={c} value={c}>{t.person.countries[c]}</option>)}
          </Select>
          <Select aria-label={t.cand.filterPassport} value={passport} onChange={(e) => setParam("passport", e.target.value)}>
            <option value="">{t.cand.filterPassport}: {t.cand.any}</option>
            <option value="expired">{t.cand.passportExpiredOpt}</option><option value="soon">{t.cand.passportSoonOpt}</option><option value="missing">{t.cand.passportMissingOpt}</option>
          </Select>
          <Input aria-label={t.cand.filterProfession} placeholder={t.cand.filterProfession} maxLength={120} value={profInput} onChange={(e) => setProfInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); setParams({ q: qInput.trim(), profession: profInput.trim() }); } }} />
          {filtered && <Button type="button" variant="secondary" onClick={() => { setQInput(""); setProfInput(""); router.replace(path); }}>{t.cand.clearFilters}</Button>}
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm font-medium text-slate-700" aria-live="polite">{total !== null && f(t.common.showing, { n: items.length, total })}</p>
          {/* Table needs width: the switch is offered from tablet size up; phones always get cards. */}
          <div role="group" aria-label={t.cand.viewLabel} className="hidden divide-x divide-slate-200 rounded-md border border-slate-300 md:inline-flex rtl:divide-x-reverse">
            {toggle("table", t.cand.viewTable, Rows3)}
            {toggle("cards", t.cand.viewCards, LayoutGrid)}
          </div>
        </div>
      </Card>

      {error && <Alert tone="danger">{error} <button className="font-semibold underline" onClick={() => load(null)}>{t.common.retry}</button></Alert>}

      {loading && items.length === 0 ? (
        <Card className="space-y-3 p-4" role="status" aria-label={t.common.loading}>{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-10" />)}</Card>
      ) : items.length === 0 && !error ? (
        <Card><EmptyState title={filtered ? t.cand.noResults : t.cand.emptyTitle} body={filtered ? t.cand.noResultsBody : t.cand.emptyBody} /></Card>
      ) : (
        <>
          {/* Cards: the whole card opens the candidate. Always used on phones. */}
          <ul className={cn("grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3", view === "table" && "md:hidden")} aria-label={t.cand.title}>
            {items.map((c) => (
              <li key={c.id} className="min-w-0">
                <Link
                  href={`/candidates/${c.id}`} data-testid="candidate-card" onClick={remember}
                  className="flex h-full min-w-0 flex-col gap-3 rounded-lg border border-slate-200 bg-white p-4 shadow-card transition-colors hover:border-navy-900/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-navy-900"
                >
                  <span className="flex min-w-0 items-center gap-3">
                    <CandidateAvatar candidateId={c.id} photoId={c.photoId} name={fullName(c)} className="size-16 text-lg" />
                    <span className="min-w-0">
                      <span className="block truncate text-base font-semibold uppercase text-navy-900" title={fullName(c)}>{fullName(c)}</span>
                      <span className="ltr-iso block font-mono text-xs text-slate-600">{c.fileNo}</span>
                    </span>
                  </span>
                  <span className="text-sm text-slate-700">{sexLabel(c.sex)}{c.profession ? ` · ${c.profession}` : ""}</span>
                  {(c.nationality || c.destinationCountry) && (
                    <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm text-slate-700" data-testid="card-countries">
                      {c.nationality && (
                        <span className="inline-flex items-center gap-1" title={t.person.nationality}>
                          <span aria-hidden className="text-base leading-none">{flagEmoji(c.nationality)}</span>
                          {t.person.countries[c.nationality] ?? c.nationality}
                        </span>
                      )}
                      {c.destinationCountry && (
                        <span className="inline-flex items-center gap-1" title={t.person.destination}>
                          <span aria-hidden className="inline-block rtl:-scale-x-100">→</span><span className="sr-only">{t.person.destination}:</span>
                          <span aria-hidden className="text-base leading-none">{flagEmoji(c.destinationCountry)}</span>
                          {country(c)}
                        </span>
                      )}
                    </span>
                  )}
                  {passportChip(c) && <span>{passportChip(c)}</span>}
                  {showApps && <span className="mt-auto">{employerChip(c)}</span>}
                </Link>
              </li>
            ))}
          </ul>

          {view === "table" && (
            <Card className="hidden overflow-hidden md:block">
              <table className="w-full text-sm">
                <thead className="bg-brand-50 text-start text-xs uppercase tracking-wide text-slate-600">
                  <tr>
                    <th scope="col" className="w-16 px-4 py-3 text-start font-semibold"><span className="sr-only">{t.photo.title}</span></th>
                    {[t.cand.fileNo, t.cand.name, t.cand.sex, t.cand.colProfession, t.cand.colPassport, ...(showApps ? [t.rec.colEmployer] : []), t.cand.created].map((h) => <th key={h} scope="col" className="px-4 py-3 text-start font-semibold">{h}</th>)}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((c) => (
                    <tr key={c.id} className="hover:bg-brand-50/60">
                      <td className="px-4 py-2"><CandidateAvatar candidateId={c.id} photoId={c.photoId} name={fullName(c)} className="size-11 text-sm" /></td>
                      <td className="px-4 py-3"><span className="ltr-iso font-mono text-xs">{c.fileNo}</span></td>
                      <td className="px-4 py-3"><Link href={`/candidates/${c.id}`} onClick={remember} className="font-medium text-navy-900 underline-offset-2 hover:underline">{fullName(c)}</Link></td>
                      <td className="px-4 py-3 text-slate-700">{sexLabel(c.sex)}</td>
                      <td className="px-4 py-3 text-slate-700">{c.profession ?? "—"}</td>
                      <td className="px-4 py-3">{passportChip(c) ?? <span className="text-slate-600">{c.passportExpiry ?? "—"}</span>}</td>
                      {showApps && <td className="px-4 py-3">{employerChip(c)}</td>}
                      <td className="px-4 py-3 text-slate-600">{date(c.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}
          {cursor && <div className="text-center"><Button variant="secondary" loading={loading} onClick={() => load(cursor)}>{t.common.loadMore}</Button></div>}
        </>
      )}
    </div>
  );
}

export default function CandidatesPage() {
  return <Suspense><CandidatesView /></Suspense>;
}
