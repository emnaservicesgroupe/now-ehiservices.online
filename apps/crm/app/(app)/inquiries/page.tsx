"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Button, Card, EmptyState, Select, Skeleton, StatusChip, type Tone } from "@globe-bridge/ui";
import Link from "next/link";
import { Mail, MessageCircle, Phone } from "lucide-react";
import { ApplicationPanel } from "@/components/application-panel";
import { InsideAlbaniaSettings } from "@/components/inside-albania-settings";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";

type Inquiry = {
  id: string; status: "new" | "contacted" | "closed"; interest: string; fullName: string; email: string; phone: string | null;
  country: string | null; message: string | null; locale: "en" | "ar"; emailVerified: boolean; consentVersion: string; consentAt: string;
  createdAt: string; version: number;
  route: "inside_albania" | "abroad" | "general"; residenceCountry: string | null; nationality: string | null; routeConflict: boolean;
  assignedUserId: string | null; assignedUserName: string | null; assignmentState: "not_applicable" | "assigned" | "needs_assignment" | "failed";
  approvalState: "pending" | "converted"; candidateId: string | null; hasApplication: boolean;
};
type HistoryRow = { id: string; outcome: string; problem: string | null; at: string; newUserName: string | null; changedByName: string | null };
type Page = { items: Inquiry[]; total: number; nextCursor: string | null };
const TONE: Record<Inquiry["status"], Tone> = { new: "warning", contacted: "info", closed: "neutral" };

export default function InquiriesPage() {
  const { t, date, f } = useI18n();
  const { can, state } = useAuth();
  const me = state.status === "authed" ? state.me : null;
  const [status, setStatus] = useState("");
  const [route, setRoute] = useState("");
  const [assignment, setAssignment] = useState("");
  const [notes, setNotes] = useState<Record<string, { tone: "success" | "danger" | "info"; text: string }>>({});
  const [histories, setHistories] = useState<Record<string, HistoryRow[]>>({});
  const [items, setItems] = useState<Inquiry[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async (after: string | null) => {
    const my = ++seq.current;
    setLoading(true); setError(null);
    try {
      const qs = new URLSearchParams({ limit: "25", ...(status ? { status } : {}), ...(route ? { route } : {}), ...(assignment ? { assignment } : {}), ...(after ? { cursor: after } : {}) });
      const p = await api<Page>(`/api/v1/inquiries?${qs}`);
      if (my !== seq.current) return;
      setItems((prev) => (after ? [...prev, ...p.items] : p.items)); setTotal(p.total); setCursor(p.nextCursor);
    } catch (e) { if (my === seq.current) setError(errorMessage(t, e)); }
    finally { if (my === seq.current) setLoading(false); }
  }, [status, route, assignment, t]);
  useEffect(() => { void load(null); }, [load]);

  async function change(i: Inquiry, next: string) {
    setBusyId(i.id); setError(null);
    try {
      const u = await api<Inquiry>(`/api/v1/inquiries/${i.id}`, { method: "PATCH", body: { version: i.version, status: next } });
      setItems((prev) => prev.map((x) => (x.id === u.id ? u : x)));
    } catch (e) {
      setError(errorMessage(t, e));
      if (e instanceof ApiError && e.code === "conflict.version") void load(null); // show what the other person did
    } finally { setBusyId(null); }
  }

  const replace = (u: Inquiry) => setItems((prev) => prev.map((x) => (x.id === u.id ? u : x)));
  async function assign(i: Inquiry) {
    setBusyId(i.id); setError(null);
    try {
      const r = await api<{ outcome: string; problem: string | null; inquiry: Inquiry }>(`/api/v1/inquiries/${i.id}/assign-inside-albania`, { method: "POST", body: {} });
      replace(r.inquiry);
      setNotes((n) => ({ ...n, [i.id]: r.outcome === "assigned"
        ? { tone: "success", text: f(t.ia.assignedNote, { name: r.inquiry.assignedUserName ?? "", date: date(new Date().toISOString()), by: me?.displayName ?? "" }) }
        : { tone: "danger", text: f(t.ia.failedNote, { why: t.ia.problems[r.problem ?? "not_configured"] ?? "" }) } }));
      if (histories[i.id]) void showHistory(i.id);
    } catch (e) { setError(errorMessage(t, e)); } finally { setBusyId(null); }
  }
  async function approve(i: Inquiry) {
    setBusyId(i.id); setError(null);
    try {
      const r = await api<{ candidateId: string; inquiry: Inquiry; fromApplication: boolean; photo: string | null }>(`/api/v1/inquiries/${i.id}/convert`, { method: "POST", body: {} });
      replace(r.inquiry);
      if (r.fromApplication) {
        const photoOk = r.photo === "imported" || r.photo === "none";
        setNotes((n) => ({ ...n, [i.id]: { tone: photoOk ? "success" : "info", text: `${t.app.converted} ${t.app.photoResult[r.photo ?? "none"] ?? ""}`.trim() } }));
      }
    } catch (e) { setError(errorMessage(t, e)); } finally { setBusyId(null); }
  }
  async function showHistory(id: string) {
    try { setHistories((h) => ({ ...h, [id]: [] })); const r = await api<{ items: HistoryRow[] }>(`/api/v1/inquiries/${id}/assignments`); setHistories((h) => ({ ...h, [id]: r.items })); }
    catch (e) { setError(errorMessage(t, e)); }
  }

  const canEdit = can("inquiry:update");
  const canConvert = can("inquiry:convert");
  const wa = (p: string) => (p.startsWith("+") ? `https://wa.me/${p.replace(/\D/g, "")}` : null);

  return (
    <div className="space-y-4">
      <div><h1 className="text-2xl font-semibold text-navy-900">{t.inq.title}</h1><p className="mt-1 max-w-3xl text-sm text-slate-600">{t.inq.subtitle}</p></div>

      {me?.isOwner && <InsideAlbaniaSettings />}

      <Card className="flex flex-wrap items-center justify-between gap-3 p-3 sm:p-4">
        <div className="flex flex-wrap gap-2">
          <Select aria-label={t.inq.status} value={status} onChange={(e) => setStatus(e.target.value)} className="sm:w-48">
            <option value="">{t.inq.all}</option>
            {Object.entries(t.inq.statuses).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </Select>
          <Select aria-label={t.ia.route} value={route} onChange={(e) => setRoute(e.target.value)} className="sm:w-48">
            <option value="">{t.ia.allRoutes}</option>
            {Object.entries(t.ia.routes).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </Select>
          <Select aria-label={t.ia.assignment} value={assignment} onChange={(e) => setAssignment(e.target.value)} className="sm:w-56">
            <option value="">{t.ia.allAssignments}</option>
            {Object.entries(t.ia.filters).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </Select>
        </div>
        <p className="text-sm text-slate-600" aria-live="polite">{total !== null && f(t.common.showing, { n: items.length, total })}</p>
      </Card>

      {error && <Alert tone="danger">{error}</Alert>}

      {loading && items.length === 0 ? (
        <div className="space-y-3" role="status" aria-label={t.common.loading}>{[0, 1, 2].map((i) => <Skeleton key={i} className="h-32" />)}</div>
      ) : items.length === 0 && !error ? (
        <Card><EmptyState title={status || route || assignment ? t.inq.noResults : t.inq.emptyTitle} body={status || route || assignment ? undefined : t.inq.emptyBody} /></Card>
      ) : (
        <ul className="space-y-3">
          {items.map((i) => (
            <li key={i.id}>
              <Card className="p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="text-base font-semibold text-navy-900">{i.fullName}</h2>
                    <p className="mt-0.5 text-sm text-slate-600">{t.inq.interests[i.interest] ?? i.interest}{i.country && i.country !== i.residenceCountry ? ` · ${t.inq.country}: ${i.country}` : ""}</p>
                    {(i.residenceCountry || i.nationality) && (
                      <p className="mt-0.5 text-sm text-slate-600">
                        {i.residenceCountry && `${t.ia.residence}: ${i.residenceCountry}`}{i.residenceCountry && i.nationality ? " · " : ""}{i.nationality && `${t.ia.nationality}: ${i.nationality}`}
                      </p>
                    )}
                    <div className="mt-2 flex flex-wrap gap-2" data-testid="inquiry-route">
                      <StatusChip tone="neutral">{t.ia.routes[i.route]}</StatusChip>
                      {i.assignmentState === "assigned" && i.route === "inside_albania" && <StatusChip tone="info">{f(t.ia.assignedTo, { name: i.assignedUserName ?? "" })}</StatusChip>}
                      {i.assignmentState === "needs_assignment" && <StatusChip tone="warning">{t.ia.needs}</StatusChip>}
                      {i.assignmentState === "failed" && <StatusChip tone="danger">{t.ia.failed}</StatusChip>}
                      {i.hasApplication && <StatusChip tone="info">{t.app.badge}</StatusChip>}
                      {i.routeConflict && <StatusChip tone="attention">{t.ia.conflict}</StatusChip>}
                      {i.approvalState === "converted"
                        ? <StatusChip tone="success">{t.ia.converted}</StatusChip>
                        : i.route === "inside_albania" && <StatusChip tone="neutral">{t.ia.pending}</StatusChip>}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <StatusChip tone={TONE[i.status]}>{t.inq.statuses[i.status]}</StatusChip>
                    {canEdit && (
                      <Select aria-label={`${t.inq.status}: ${i.fullName}`} value={i.status} disabled={busyId === i.id} onChange={(e) => change(i, e.target.value)} className="min-h-9 w-36 py-1">
                        {Object.entries(t.inq.statuses).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                      </Select>
                    )}
                  </div>
                </div>

                <p className="mt-3 whitespace-pre-wrap break-words text-sm text-slate-800">{i.message ?? <span className="text-slate-500">{t.inq.noMessage}</span>}</p>

                <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                  <a href={`mailto:${i.email}`} className="inline-flex min-h-11 items-center gap-1.5 text-navy-900 underline-offset-2 hover:underline"><Mail className="size-4" aria-hidden /><span className="ltr-iso">{i.email}</span></a>
                  {i.phone && <a href={`tel:${i.phone.replace(/[^\d+]/g, "")}`} className="inline-flex min-h-11 items-center gap-1.5 text-navy-900 underline-offset-2 hover:underline"><Phone className="size-4" aria-hidden /><span className="ltr-iso">{i.phone}</span></a>}
                  {i.phone && wa(i.phone) && <a href={wa(i.phone)!} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center gap-1.5 text-navy-900 underline-offset-2 hover:underline"><MessageCircle className="size-4" aria-hidden />{t.inq.wa}</a>}
                  {!i.emailVerified && <StatusChip tone="attention">{t.inq.unverified}</StatusChip>}
                </div>
                <p className="mt-1 text-xs text-slate-500">{t.inq.received}: {date(i.createdAt)} · {t.inq.consent}: <span className="ltr-iso">{i.consentVersion}</span> · {date(i.consentAt)}</p>

                {i.hasApplication && <ApplicationPanel inquiryId={i.id} />}

                {notes[i.id] && <div className="mt-3"><Alert tone={notes[i.id]!.tone}>{notes[i.id]!.text}</Alert></div>}
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {me?.isOwner && i.approvalState === "pending" && !(i.route === "inside_albania" && i.assignmentState === "assigned") && (
                    <Button variant="secondary" loading={busyId === i.id} onClick={() => assign(i)}>{t.ia.assign}</Button>
                  )}
                  {canConvert && i.approvalState === "pending" && (me?.isOwner || i.assignedUserId !== me?.id) && (
                    <Button loading={busyId === i.id} onClick={() => approve(i)}>{t.ia.approve}</Button>
                  )}
                  {i.candidateId && <Link href={`/candidates/${i.candidateId}`} className="inline-flex min-h-11 items-center text-sm font-medium text-navy-900 underline underline-offset-2">{t.ia.openCandidate}</Link>}
                  {i.route === "inside_albania" && (
                    <details className="text-sm" onToggle={(e) => { if ((e.target as HTMLDetailsElement).open && !histories[i.id]) void showHistory(i.id); }}>
                      <summary className="inline-flex min-h-11 cursor-pointer items-center text-slate-700">{t.ia.history}</summary>
                      <ul className="mt-1 space-y-1 text-slate-600">
                        {(histories[i.id] ?? []).map((h) => (
                          <li key={h.id}>{f(t.ia.historyRow, { date: date(h.at), outcome: `${t.ia.outcomes[h.outcome] ?? h.outcome}${h.newUserName && h.outcome === "assigned" ? `: ${h.newUserName}` : ""}${h.problem ? ` (${t.ia.problems[h.problem] ?? h.problem})` : ""}`, by: h.changedByName ?? t.ia.system })}</li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
              </Card>
            </li>
          ))}
        </ul>
      )}
      {cursor && <div className="text-center"><Button variant="secondary" loading={loading} onClick={() => load(cursor)}>{t.common.loadMore}</Button></div>}
    </div>
  );
}
