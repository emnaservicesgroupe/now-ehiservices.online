"use client";
import { LogoEditor } from "@/components/logo";
import { AgencyDeals, AgencyStructure } from "@/components/agency-deals";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { Alert, Button, Card, Field, Input, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { ArrowLeft } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { newKey } from "@/lib/applications";
import { isoToLocal, localToIso } from "@/lib/calendar";
import { tiranaToday } from "@/lib/candidates";
import { ConfirmButton } from "@/components/confirm-button";
import { isOverdue, STATUS_TONE, type Agency, type AgencyEvent, type FollowUp } from "@/lib/agencies";

const FIELDS = ["name", "country", "city", "address", "contactPerson", "phone", "whatsapp", "email", "website", "notes"] as const;
type Draft = Record<(typeof FIELDS)[number], string>;
const toDraft = (a: Agency): Draft => Object.fromEntries(FIELDS.map((k) => [k, (a[k] as string | null) ?? ""])) as Draft;

function FollowUpItem({ x, canWork, onChanged }: { x: FollowUp; canWork: boolean; onChanged: () => void }) {
  const { t, f, date } = useI18n();
  const uid = useId();
  const [mode, setMode] = useState<"" | "done" | "reschedule" | "cancel">("");
  const [note, setNote] = useState("");
  const [local, setLocal] = useState(isoToLocal(x.dueAt));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const overdue = x.state === "open" && isOverdue(x.dueAt, tiranaToday());

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await api(`/api/v1/agency-follow-ups/${x.id}`, { method: "POST", idempotencyKey: newKey(),
        body: { version: x.version, action: mode, note: note.trim(), ...(mode === "reschedule" ? { dueAt: localToIso(local) } : {}) } });
      setMode(""); setNote(""); onChanged();
    } catch (err) { setError(errorMessage(t, err)); if (err instanceof ApiError && err.code === "conflict.version") onChanged(); }
    finally { setBusy(false); }
  }

  return (
    <li className="space-y-2 py-3" data-testid="follow-up">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium text-navy-900">{x.purpose}</p>
          <p className="text-sm text-slate-600">{date(x.dueAt)}{x.assignee ? ` · ${x.assignee.name}` : ""}</p>
          {x.outcome && <p className="text-sm text-slate-700">{f(t.ag.outcome, { o: x.outcome })}</p>}
        </div>
        <StatusChip tone={x.state === "open" ? (overdue ? "danger" : "info") : x.state === "done" ? "success" : "neutral"}>
          {overdue ? t.ag.overdue : t.ag.fuState[x.state]}
        </StatusChip>
      </div>
      {x.state === "open" && canWork && !mode && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => setMode("done")}>{t.ag.done}</Button>
          <Button size="sm" variant="ghost" onClick={() => setMode("reschedule")}>{t.ag.reschedule}</Button>
          <Button size="sm" variant="ghost" onClick={() => setMode("cancel")}>{t.ag.cancelFu}</Button>
        </div>
      )}
      {mode && (
        <form onSubmit={save} className="grid gap-2 sm:grid-cols-3" noValidate>
          {mode === "reschedule" && (
            <Field label={t.ag.due} htmlFor={`${uid}-d`}><Input id={`${uid}-d`} type="datetime-local" value={local} onChange={(e) => setLocal(e.target.value)} required /></Field>
          )}
          <div className={mode === "reschedule" ? "sm:col-span-2" : "sm:col-span-3"}>
            <Field label={t.ag.note} htmlFor={`${uid}-n`}><Input id={`${uid}-n`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} required /></Field>
          </div>
          {error && <div className="sm:col-span-3"><Alert tone="danger">{error}</Alert></div>}
          <div className="flex justify-end gap-2 sm:col-span-3">
            <Button type="button" variant="ghost" onClick={() => { setMode(""); setError(null); }}>{t.common.cancel}</Button>
            <Button type="submit" loading={busy} disabled={note.trim().length < 3}>{mode === "done" ? t.ag.done : mode === "cancel" ? t.ag.cancelFu : t.ag.saveFu}</Button>
          </div>
        </form>
      )}
    </li>
  );
}

export default function AgencyPage() {
  const { id } = useParams<{ id: string }>();
  const { t, f, date } = useI18n();
  const { can, state } = useAuth();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const uid = useId();
  const [a, setA] = useState<Agency | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [followUps, setFollowUps] = useState<FollowUp[]>([]);
  const [history, setHistory] = useState<AgencyEvent[]>([]);
  const [cands, setCands] = useState<{ id: string; fileNo: string | null; name: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [ok, setOk] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [users, setUsers] = useState<{ id: string; name: string }[]>([]);
  const [re, setRe] = useState({ userId: "", reason: "" });
  const [fu, setFu] = useState({ local: "", purpose: "" });

  const load = useCallback(async () => {
    try {
      const [x, fl, h, c] = await Promise.all([
        api<Agency>(`/api/v1/agencies/${id}`),
        api<{ items: FollowUp[] }>(`/api/v1/agencies/${id}/follow-ups`),
        api<{ items: AgencyEvent[] }>(`/api/v1/agencies/${id}/history`),
        api<{ items: { id: string; fileNo: string | null; name: string }[] }>(`/api/v1/agencies/${id}/candidates`),
      ]);
      setA(x); setDraft(toDraft(x)); setFollowUps(fl.items); setHistory(h.items); setCands(c.items);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) setNotFound(true); else setError(errorMessage(t, e));
    }
  }, [id, t]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!isOwner) return;
    api<{ users: { id: string; name: string }[] }>("/api/v1/agencies/assignees").then((r) => setUsers(r.users)).catch(() => undefined);
  }, [isOwner]);

  async function patch(body: Record<string, unknown>, msg = t.ag.saved) {
    if (!a) return;
    setBusy(true); setError(null); setOk(null); setErrors({});
    try {
      const x = await api<Agency>(`/api/v1/agencies/${a.id}`, { method: "PATCH", body: { version: a.version, ...body } });
      setOk(msg); setA(x); setDraft(toDraft(x)); void load();
    } catch (err) {
      setError(errorMessage(t, err)); setErrors(fieldErrors(err));
      if (err instanceof ApiError && err.code === "conflict.version") void load();
    } finally { setBusy(false); }
  }

  function saveDetails(e: FormEvent) {
    e.preventDefault();
    if (!a || !draft) return;
    const changed: Record<string, string> = {};
    for (const k of FIELDS) if (draft[k].trim() !== ((a[k] as string | null) ?? "")) changed[k] = draft[k].trim();
    if (Object.keys(changed).length) void patch(changed);
  }

  async function reassign(e: FormEvent) {
    e.preventDefault();
    if (!a) return;
    setBusy(true); setError(null); setOk(null);
    try {
      await api(`/api/v1/agencies/${a.id}/reassign`, { method: "POST", idempotencyKey: newKey(), body: { version: a.version, userId: re.userId || null, reason: re.reason.trim() } });
      setRe({ userId: "", reason: "" }); setOk(t.ag.reassignOk); await load();
    } catch (err) { setError(errorMessage(t, err)); if (err instanceof ApiError && err.code === "conflict.version") void load(); }
    finally { setBusy(false); }
  }

  async function addFollowUp(e: FormEvent) {
    e.preventDefault();
    if (!a) return;
    setBusy(true); setError(null); setOk(null);
    try {
      await api(`/api/v1/agencies/${a.id}/follow-ups`, { method: "POST", idempotencyKey: newKey(), body: { dueAt: localToIso(fu.local), purpose: fu.purpose.trim() } });
      setFu({ local: "", purpose: "" }); setOk(t.ag.fuAdded); await load();
    } catch (err) { setError(errorMessage(t, err)); }
    finally { setBusy(false); }
  }

  if (notFound) return <Card className="p-6"><p className="text-slate-700">{t.ag.none}</p><Link href="/agencies" className="mt-3 inline-block text-navy-700 underline">{t.ag.back}</Link></Card>;
  if (!a || !draft) return <div className="space-y-3" role="status" aria-label={t.common.loading}>{error ? <Alert tone="danger">{error}</Alert> : [0, 1, 2].map((i) => <Skeleton key={i} className="h-24" />)}</div>;

  const canEdit = can("agency:update") && a.status !== "archived";
  const hasContacts = !!(a.phone || a.whatsapp) && !!a.email;
  const input = (k: (typeof FIELDS)[number], label: string, extra: Record<string, unknown> = {}) => (
    <Field label={label} htmlFor={`${uid}-${k}`} error={errors[k]}>
      <Input id={`${uid}-${k}`} value={draft[k]} disabled={!canEdit} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} {...extra} />
    </Field>
  );

  return (
    <div className="space-y-4">
      <Link href="/agencies" className="inline-flex min-h-11 items-center gap-2 text-sm font-medium text-navy-700"><ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />{t.ag.back}</Link>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-navy-900">{a.name}</h1>
          <p className="mt-1 text-sm text-slate-600">{[a.country, a.city].filter(Boolean).join(" · ")} · {a.owner ? f(t.ag.responsible, { name: a.owner.name }) : t.ag.unassigned}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {a.needsReview && <StatusChip tone="attention">{t.ag.needsReview}</StatusChip>}
          <StatusChip tone={STATUS_TONE[a.status]}>{t.ag.status[a.status]}</StatusChip>
        </div>
      </div>

      {error && <Alert tone="danger">{error}</Alert>}
      {ok && <div aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
      {a.needsReview && (
        <Alert tone="warning">
          <span>{t.ag.reviewNote}</span>
          {isOwner && <Button size="sm" variant="secondary" className="ms-3" onClick={() => void patch({ needsReview: false })}>{t.ag.clearReview}</Button>}
        </Alert>
      )}

      <Card className="p-4 sm:p-6">
        <h2 className="mb-3 text-base font-semibold text-navy-900">{t.ag.details}</h2>
        <form onSubmit={saveDetails} className="grid gap-3 sm:grid-cols-3" noValidate>
          {input("name", t.ag.name, { maxLength: 160 })}
          {input("country", t.ag.country, { maxLength: 2 })}
          {input("city", t.ag.city, { maxLength: 120 })}
          {input("address", t.ag.address, { maxLength: 300 })}
          {input("contactPerson", t.ag.contactPerson, { maxLength: 120 })}
          {input("website", t.ag.website, { maxLength: 300, dir: "ltr" })}
          {input("phone", t.ag.phone, { maxLength: 40, inputMode: "tel", placeholder: t.ag.phoneHint, dir: "ltr" })}
          {input("whatsapp", t.ag.whatsapp, { maxLength: 40, inputMode: "tel", placeholder: t.ag.phoneHint, dir: "ltr" })}
          {input("email", t.ag.email, { maxLength: 254, type: "email", dir: "ltr" })}
          <div className="sm:col-span-3">{input("notes", t.ag.notes, { maxLength: 2000 })}</div>
          {canEdit && <div className="flex justify-end sm:col-span-3"><Button type="submit" loading={busy}>{t.common.save}</Button></div>}
        </form>
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-4">
          {canEdit && a.status === "draft" && <Button variant="secondary" disabled={!hasContacts} onClick={() => void patch({ status: "active" })}>{t.ag.activate}</Button>}
          {canEdit && a.status === "draft" && !hasContacts && <p className="text-sm text-slate-600">{t.ag.contactsRule}</p>}
          {canEdit && a.status === "active" && <Button variant="ghost" onClick={() => void patch({ status: "draft" })}>{t.ag.toDraft}</Button>}
          {isOwner && a.status === "active" && <Button variant="ghost" onClick={() => void patch({ status: "suspended" })}>{t.ag.suspend}</Button>}
          {isOwner && (a.status === "suspended" || a.status === "archived") && <Button variant="secondary" onClick={() => void patch({ status: "active" })}>{t.ag.reactivate}</Button>}
          {isOwner && a.status !== "archived" && <ConfirmButton label={t.ag.archive} confirm={t.ag.archiveConfirm} busy={busy} onConfirm={() => void patch({ status: "archived" })} />}
        </div>
      </Card>

      <LogoEditor kind="agency" id={a.id} name={a.name} canEdit={canEdit} />
      <AgencyStructure agency={a} onChanged={() => void load()} />
      <AgencyDeals agency={a} />

      <Card className="p-4 sm:p-6">
        <h2 className="text-base font-semibold text-navy-900">{t.ag.reassign}</h2>
        {isOwner ? (
          <form onSubmit={reassign} className="mt-3 grid gap-3 sm:grid-cols-3" noValidate>
            <Field label={t.ag.reassignTo} htmlFor={`${uid}-ru`}>
              <Select id={`${uid}-ru`} value={re.userId} onChange={(e) => setRe({ ...re, userId: e.target.value })}>
                <option value="">{t.ag.nobody}</option>
                {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </Select>
            </Field>
            <div className="sm:col-span-2"><Field label={t.ag.reason} htmlFor={`${uid}-rr`}><Input id={`${uid}-rr`} value={re.reason} maxLength={500} onChange={(e) => setRe({ ...re, reason: e.target.value })} /></Field></div>
            <div className="flex justify-end sm:col-span-3"><Button type="submit" loading={busy} disabled={re.reason.trim().length < 3 || (re.userId || null) === (a.owner?.id ?? null)}>{t.ag.reassign}</Button></div>
          </form>
        ) : <p className="mt-2 text-sm text-slate-600">{t.ag.ownerOnlyNote}</p>}
      </Card>

      <Card className="p-4 sm:p-6">
        <h2 className="text-base font-semibold text-navy-900">{t.ag.followUps}</h2>
        {canEdit && (
          <form onSubmit={addFollowUp} className="mt-3 grid gap-3 sm:grid-cols-3" noValidate aria-label={t.ag.addFollowUp}>
            <Field label={t.ag.due} htmlFor={`${uid}-fd`}><Input id={`${uid}-fd`} type="datetime-local" value={fu.local} onChange={(e) => setFu({ ...fu, local: e.target.value })} required /></Field>
            <div className="sm:col-span-2"><Field label={t.ag.purpose} htmlFor={`${uid}-fp`}><Input id={`${uid}-fp`} value={fu.purpose} maxLength={300} onChange={(e) => setFu({ ...fu, purpose: e.target.value })} required /></Field></div>
            <div className="flex justify-end sm:col-span-3"><Button type="submit" variant="secondary" loading={busy} disabled={!fu.local || fu.purpose.trim().length < 3}>{t.ag.addFollowUp}</Button></div>
          </form>
        )}
        {followUps.length === 0 ? <p className="mt-3 text-sm text-slate-600">{t.ag.noFollowUps}</p> : (
          <ul className="mt-2 divide-y divide-slate-100">{followUps.map((x) => <FollowUpItem key={x.id} x={x} canWork={canEdit} onChanged={() => void load()} />)}</ul>
        )}
      </Card>

      <Card className="p-4 sm:p-6">
        <h2 className="text-base font-semibold text-navy-900">{t.ag.linked}</h2>
        {cands.length === 0 ? <p className="mt-2 text-sm text-slate-600">{t.ag.noCandidates}</p> : (
          <ul className="mt-2 divide-y divide-slate-100">
            {cands.map((c) => <li key={c.id} className="py-2"><Link href={`/candidates/${c.id}`} className="font-medium text-navy-900 underline-offset-2 hover:underline">{c.name}</Link>{c.fileNo && <span className="ms-2 text-sm text-slate-600">{c.fileNo}</span>}</li>)}
          </ul>
        )}
      </Card>

      <Card className="p-4 sm:p-6">
        <h2 className="text-base font-semibold text-navy-900">{t.ag.history}</h2>
        <ol className="mt-2 space-y-2" data-testid="agency-history">
          {history.slice().reverse().map((ev) => (
            <li key={ev.id} className="text-sm">
              <p className="font-medium text-navy-900">{t.ag.ev[ev.kind]}
                {ev.kind === "owner" && <span className="font-normal text-slate-700"> · {f(t.ag.evOwner, { from: (ev.detail["fromName"] as string) ?? t.ag.unassigned, to: (ev.detail["toName"] as string) ?? t.ag.unassigned })}</span>}
                {ev.kind === "status" && typeof ev.detail["to"] === "string" && <span className="font-normal text-slate-700"> · {t.ag.status[ev.detail["to"] as Agency["status"]] ?? ""}</span>}
              </p>
              {ev.reason && <p className="text-slate-700">{ev.reason}</p>}
              {ev.kind === "owner" && Number(ev.detail["followUpsMoved"]) > 0 && <p className="text-slate-600">{f(t.ag.followUpsMoved, { n: Number(ev.detail["followUpsMoved"]) })}</p>}
              <p className="text-xs text-slate-500">{f(t.ag.by, { actor: ev.actor, date: date(ev.at) })}</p>
            </li>
          ))}
        </ol>
      </Card>
    </div>
  );
}
