"use client";
import { flagEmoji } from "@/lib/flags";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Alert, Button, Card, EmptyState, Input, Select, Skeleton, StatusChip, cn } from "@globe-bridge/ui";
import { CheckSquare, FileDown, FileText, Share2, LayoutGrid, Plus, Rows3, Search } from "lucide-react";
import { fmt } from "@/lib/i18n";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { passportState, type Candidate, type CandidatePage, type Sex } from "@/lib/candidates";
import { STATUS_TONE, type ApplicationStatus } from "@/lib/applications";
import { CandidateAvatar } from "@/components/candidate-avatar";
import { ShareForm } from "@/components/share-form";
import { ExportPanel } from "@/components/export-panel";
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
  const created = /^\d{1,3}$/.test(sp.get("createdWithinDays") ?? "") ? sp.get("createdWithinDays")! : "";
  const [qInput, setQInput] = useState(q);
  const [profInput, setProfInput] = useState(profession);
  const [items, setItems] = useState<CandidatePage["items"]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [sexCounts, setSexCounts] = useState<CandidatePage["sexCounts"] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  // Choosing candidates for a company report (and, later, for sending to an employer). Kept in the order chosen.
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<{ id: string; name: string }[]>([]);
  const [exporting, setExporting] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [reportFor, setReportFor] = useState("");
  const isPicked = (id: string) => picked.some((p) => p.id === id);
  const flip = (id: string, name: string) => setPicked((all) => (all.some((p) => p.id === id) ? all.filter((p) => p.id !== id) : [...all, { id, name }]));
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
      const qs = new URLSearchParams({ limit: "25", ...(sex ? { sex } : {}), ...(q ? { q } : {}), ...(appStatus ? { applicationStatus: appStatus } : {}), ...(created ? { createdWithinDays: created } : {}), ...(nationality ? { nationality } : {}), ...(destination ? { destinationCountry: destination } : {}), ...(profession ? { profession } : {}), ...(passport ? { passport } : {}), ...(after ? { cursor: after } : {}) });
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
  }, [sex, q, appStatus, nationality, destination, profession, passport, created, t]);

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
  const filtered = Boolean(sex || q || appStatus || nationality || destination || profession || passport || created);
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
              <option value="any">{t.dashx.withApplication}</option>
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
          {created && <StatusChip tone="info">{f(t.dashx.createdChip, { n: created })}</StatusChip>}
          {filtered && <Button type="button" variant="secondary" onClick={() => { setQInput(""); setProfInput(""); router.replace(path); }}>{t.cand.clearFilters}</Button>}
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm font-medium text-slate-700" aria-live="polite">{total !== null && f(t.common.showing, { n: items.length, total })}</p>
          {/* Table needs width: the switch is offered from tablet size up; phones always get cards. */}
          <Button type="button" variant={selecting ? "primary" : "secondary"} aria-pressed={selecting} onClick={() => setSelecting((v) => !v)} data-testid="select-mode">
            <CheckSquare className="size-4" aria-hidden />{selecting ? t.pt.selectDone : t.pt.select}
          </Button>
          <div role="group" aria-label={t.cand.viewLabel} className="hidden divide-x divide-slate-200 rounded-md border border-slate-300 md:inline-flex rtl:divide-x-reverse">
            {toggle("table", t.cand.viewTable, Rows3)}
            {toggle("cards", t.cand.viewCards, LayoutGrid)}
          </div>
        </div>
      </Card>

      {selecting && (
        <Card className="sticky top-2 z-20 flex flex-wrap items-end gap-3 p-3" data-testid="selection-bar">
          <p className="text-sm font-semibold text-navy-900" aria-live="polite">{fmt(t.pt.selected, { n: picked.length })}</p>
          <label className="flex min-w-56 flex-1 flex-col text-xs text-slate-700">{t.pt.reportCompany}
            <Input value={reportFor} maxLength={120} onChange={(e) => setReportFor(e.target.value)} />
          </label>
          <Button type="button" disabled={picked.length === 0 || picked.length > 20}
            onClick={() => router.push(`/print/candidates?ids=${picked.map((p) => p.id).join(",")}${reportFor.trim() ? `&for=${encodeURIComponent(reportFor.trim())}` : ""}`)}>
            <FileText className="size-4" aria-hidden />{t.pt.companyReport}
          </Button>
          {can("candidate:share") && !sharing && (
            <Button type="button" variant="secondary" disabled={picked.length === 0 || picked.length > 20} onClick={() => setSharing(true)} data-testid="share-open">
              <Share2 className="size-4" aria-hidden />{t.sh.share}
            </Button>
          )}
          {can("candidate:export") && !exporting && (
            <Button type="button" variant="secondary" disabled={picked.length === 0} onClick={() => setExporting(true)} data-testid="export-open">
              <FileDown className="size-4" aria-hidden />{t.exp.open}
            </Button>
          )}
          {picked.length > 0 && <Button type="button" variant="ghost" onClick={() => setPicked([])}>{t.pt.clear}</Button>}
          {exporting && picked.length > 0 && <ExportPanel candidateIds={picked.map((p) => p.id)} onClose={() => setExporting(false)} />}
          {sharing && picked.length > 0 && picked.length <= 20 && <ShareForm candidateIds={picked.map((p) => p.id)} onDone={() => setSharing(false)} />}
          {picked.length > 20 && <p className="w-full text-xs text-amber-800">{fmt(t.pt.selectMax, { n: 20 })}</p>}
        </Card>
      )}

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
              <li key={c.id} className="relative min-w-0">
                {selecting && (
                  <input type="checkbox" className="absolute end-3 top-3 z-10 size-5" checked={isPicked(c.id)} onChange={() => flip(c.id, fullName(c))}
                    aria-label={fmt(t.pt.choose, { name: fullName(c) })} data-testid="pick-candidate" />
                )}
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
                    {selecting && <th scope="col" className="w-10 px-4 py-3"><span className="sr-only">{t.pt.select}</span></th>}
                    <th scope="col" className="w-16 px-4 py-3 text-start font-semibold"><span className="sr-only">{t.photo.title}</span></th>
                    {[t.cand.fileNo, t.cand.name, t.cand.sex, t.cand.colProfession, t.cand.colPassport, ...(showApps ? [t.rec.colEmployer] : []), t.cand.created].map((h) => <th key={h} scope="col" className="px-4 py-3 text-start font-semibold">{h}</th>)}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((c) => (
                    <tr key={c.id} className="hover:bg-brand-50/60">
                      {selecting && <td className="px-4 py-2"><input type="checkbox" className="size-5" checked={isPicked(c.id)} onChange={() => flip(c.id, fullName(c))} aria-label={fmt(t.pt.choose, { name: fullName(c) })} /></td>}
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
