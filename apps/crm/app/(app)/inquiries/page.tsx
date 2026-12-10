"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Button, Card, EmptyState, Select, Skeleton, StatusChip, type Tone } from "@globe-bridge/ui";
import { Mail, MessageCircle, Phone } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";

type Inquiry = {
  id: string; status: "new" | "contacted" | "closed"; interest: string; fullName: string; email: string; phone: string | null;
  country: string | null; message: string | null; locale: "en" | "ar"; emailVerified: boolean; consentVersion: string; consentAt: string;
  createdAt: string; version: number;
};
type Page = { items: Inquiry[]; total: number; nextCursor: string | null };
const TONE: Record<Inquiry["status"], Tone> = { new: "warning", contacted: "info", closed: "neutral" };

export default function InquiriesPage() {
  const { t, date, f } = useI18n();
  const { can } = useAuth();
  const [status, setStatus] = useState("");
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
      const qs = new URLSearchParams({ limit: "25", ...(status ? { status } : {}), ...(after ? { cursor: after } : {}) });
      const p = await api<Page>(`/api/v1/inquiries?${qs}`);
      if (my !== seq.current) return;
      setItems((prev) => (after ? [...prev, ...p.items] : p.items)); setTotal(p.total); setCursor(p.nextCursor);
    } catch (e) { if (my === seq.current) setError(errorMessage(t, e)); }
    finally { if (my === seq.current) setLoading(false); }
  }, [status, t]);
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

  const canEdit = can("inquiry:update");
  const wa = (p: string) => (p.startsWith("+") ? `https://wa.me/${p.replace(/\D/g, "")}` : null);

  return (
    <div className="space-y-4">
      <div><h1 className="text-2xl font-semibold text-navy-900">{t.inq.title}</h1><p className="mt-1 max-w-3xl text-sm text-slate-600">{t.inq.subtitle}</p></div>

      <Card className="flex flex-wrap items-center justify-between gap-3 p-3 sm:p-4">
        <Select aria-label={t.inq.status} value={status} onChange={(e) => setStatus(e.target.value)} className="sm:w-56">
          <option value="">{t.inq.all}</option>
          {Object.entries(t.inq.statuses).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </Select>
        <p className="text-sm text-slate-600" aria-live="polite">{total !== null && f(t.common.showing, { n: items.length, total })}</p>
      </Card>

      {error && <Alert tone="danger">{error}</Alert>}

      {loading && items.length === 0 ? (
        <div className="space-y-3" role="status" aria-label={t.common.loading}>{[0, 1, 2].map((i) => <Skeleton key={i} className="h-32" />)}</div>
      ) : items.length === 0 && !error ? (
        <Card><EmptyState title={status ? t.inq.noResults : t.inq.emptyTitle} body={status ? undefined : t.inq.emptyBody} /></Card>
      ) : (
        <ul className="space-y-3">
          {items.map((i) => (
            <li key={i.id}>
              <Card className="p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="text-base font-semibold text-navy-900">{i.fullName}</h2>
                    <p className="mt-0.5 text-sm text-slate-600">{t.inq.interests[i.interest] ?? i.interest}{i.country ? ` · ${t.inq.country}: ${i.country}` : ""}</p>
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
              </Card>
            </li>
          ))}
        </ul>
      )}
      {cursor && <div className="text-center"><Button variant="secondary" loading={loading} onClick={() => load(cursor)}>{t.common.loadMore}</Button></div>}
    </div>
  );
}
