"use client";
import { useEffect, useId, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { Alert, Button, Field, Input, Select, StatusChip, cn, type Tone } from "@globe-bridge/ui";
import { FileText, Image as ImageIcon, Loader2, Sparkles, Upload, Video, X } from "lucide-react";
import { api, apiUpload, apiUploadBinary } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { dirOf, type Dict } from "@/lib/i18n";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { isoToDisplay } from "@/lib/date-input";
import { draftPayload, type Candidate, type Draft, type Entity } from "@/lib/candidates";
import { CandidateFields, DESTINATION_CODES, NATIONALITIES } from "@/components/candidate-fields";
import {
  DOC_KINDS, MAX_FILES, MAX_FILE_BYTES, buildDraft, canCreate, emptyTyped, fieldState, isVideo, planContacts, planStorage, typedErrors,
  type Choice, type FieldState, type Reading, type Storage, type Typed,
} from "@/lib/assistant";

type Status = { engine: string; ocrAvailable: boolean };
type ItemState = "queued" | "reading" | "read" | "failed" | "video" | "big";
type Item = { id: string; file: File; state: ItemState; reading?: Reading; error?: string; choice: Choice };
type StepState = "pending" | "running" | "ok" | "failed" | "skipped";
type Step = { key: string; label: string; state: StepState; message?: string };

const ORDER: Array<keyof Draft> = ["givenNames", "familyName", "sex", "dateOfBirth", "nationality", "passportExpiry", "profession", "destinationCountry", "fatherGivenNames", "fatherFamilyName", "motherGivenNames", "motherFamilyName"];
const BADGE_TONE: Record<FieldState, Tone> = { typed: "info", checked: "success", unverified: "warning", edited: "neutral", empty: "neutral" };
const uid = () => crypto.randomUUID();
const fileKey = (f: File) => `${f.name}:${f.size}:${f.lastModified}`;
const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

function fieldLabel(t: Dict, k: keyof Draft): string {
  const m: Record<keyof Draft, string> = {
    givenNames: t.cand.givenNames, familyName: t.cand.familyName, sex: t.cand.sex, dateOfBirth: t.person.dob, nationality: t.person.nationality, passportExpiry: t.person.passportExpiry,
    profession: t.person.profession, destinationCountry: t.person.destination, fatherGivenNames: t.person.fatherGiven, fatherFamilyName: t.person.fatherFamily,
    motherGivenNames: t.person.motherGiven, motherFamilyName: t.person.motherFamily,
  };
  return m[k];
}
function showValue(t: Dict, k: keyof Draft, v: string): string {
  if (k === "sex") return v === "male" ? t.common.male : v === "female" ? t.common.female : t.common.unknown;
  if (k === "nationality" || k === "destinationCountry") return (t.person.countries as Record<string, string>)[v] ?? v;
  if (k === "dateOfBirth" || k === "passportExpiry") return isoToDisplay(v, "date") || v;
  return v;
}

/** The floating "Assistant" button and its panel. State lives here, so closing the panel never loses a draft. */
export function AssistantPanel() {
  const { t, f, locale } = useI18n();
  const titleId = useId(), fileInputId = useId();
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [entities, setEntities] = useState<Entity[] | null>(null);
  const [entityId, setEntityId] = useState("");
  const [items, setItems] = useState<Item[]>([]);
  const [typed, setTyped] = useState<Typed>(emptyTyped());
  const [overrides, setOverrides] = useState<Partial<Draft>>({});
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [steps, setSteps] = useState<Step[]>([]);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [over, setOver] = useState(false);
  const launcher = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const reading = useRef(false);
  const idemKey = useRef(uid());
  const stepsRef = useRef<HTMLElement>(null);
  // The results of pressing Create sit at the end of a long panel: bring them into view so success or a failed step is never out of sight.
  useEffect(() => { if (steps.length > 0) stepsRef.current?.scrollIntoView({ block: "nearest" }); }, [steps, createdId]);

  // ---- what is known about the reader and the companies (once, when the panel is first opened)
  useEffect(() => {
    if (!open || status) return;
    api<Status>("/api/v1/assistant/status").then(setStatus).catch(() => setStatus({ engine: "-", ocrAvailable: false }));
    api<{ items: Entity[] }>("/api/v1/reference/entities").then((r) => { setEntities(r.items); if (r.items.length === 1) setEntityId(r.items[0]!.id); }).catch(() => setEntities([]));
  }, [open, status]);

  // ---- reading the dropped files, one at a time (the reader is heavy; this also keeps the order the person dropped them in)
  useEffect(() => {
    if (reading.current) return;
    const next = items.find((i) => i.state === "queued");
    if (!next) return;
    reading.current = true;
    setItems((cur) => cur.map((i) => (i.id === next.id ? { ...i, state: "reading" } : i)));
    void (async () => {
      try {
        // The name travels percent-encoded: a header cannot carry Arabic letters as they are.
        const r = await apiUpload<Reading>("/api/v1/assistant/read", next.file, "application/octet-stream", { "x-file-name": encodeURIComponent(next.file.name) });
        setItems((cur) => cur.map((i) => (i.id === next.id ? { ...i, state: "read", reading: r } : i)));
      } catch (e) {
        setItems((cur) => cur.map((i) => (i.id === next.id ? { ...i, state: "failed", error: errorMessage(t, e) } : i)));
      } finally { reading.current = false; }
    })();
  }, [items, t]);

  const readItems = items.filter((i) => i.state === "read" && i.reading);
  const readings = readItems.map((i) => i.reading!);
  const built = useMemo(() => buildDraft(readItems.map((i) => i.reading!), typed, { nationalities: NATIONALITIES, destinations: DESTINATION_CODES }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, typed]);
  const draft: Draft = { ...built.draft, ...overrides };
  const storage: Storage[] = planStorage(readings, Object.fromEntries(readItems.map((it, i) => [i, it.choice])));
  const contacts = useMemo(() => planContacts(typed, readItems.map((i) => i.reading!)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, typed]);
  const wanted = contacts.filter((c) => (c.source === "typed" ? true : picked[c.id] === true));
  const tErr = typedErrors(typed);
  const working = items.some((i) => i.state === "queued" || i.state === "reading");
  const locked = busy || createdId !== null;
  const ready = Boolean(entityId) && canCreate(draft) && !tErr.email && !tErr.phone && !working && !locked;

  // ---- opening, closing, keyboard
  const close = () => { setOpen(false); window.setTimeout(() => launcher.current?.focus(), 0); };
  useEffect(() => { if (open) window.setTimeout(() => panel.current?.focus(), 0); }, [open]);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") { e.stopPropagation(); close(); return; }
    if (e.key !== "Tab" || !panel.current) return;
    const nodes = [...panel.current.querySelectorAll<HTMLElement>('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')].filter((n) => n.offsetParent !== null || n === document.activeElement);
    if (nodes.length === 0) return;
    const first = nodes[0]!, last = nodes[nodes.length - 1]!;
    if (e.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };

  // ---- adding files
  function addFiles(list: FileList | File[]) {
    const incoming = Array.from(list);
    const have = new Set(items.map((i) => fileKey(i.file)));
    let room = MAX_FILES - items.filter((i) => i.state !== "video").length;
    let dropped = 0;
    const added: Item[] = [];
    for (const file of incoming) {
      if (have.has(fileKey(file))) continue;
      have.add(fileKey(file));
      if (isVideo(file)) { added.push({ id: uid(), file, state: "video", choice: "auto" }); continue; }
      if (room <= 0) { dropped++; continue; }
      room--;
      added.push({ id: uid(), file, state: file.size > MAX_FILE_BYTES ? "big" : "queued", choice: "auto" });
    }
    setNotice(dropped ? f(t.asst.tooMany, { n: MAX_FILES }) : null);
    if (added.length) setItems((cur) => [...cur, ...added]);
  }
  const onDrop = (e: DragEvent) => { e.preventDefault(); setOver(false); if (!locked) addFiles(e.dataTransfer.files); };

  const setTypedField = <K extends keyof Typed>(k: K, v: Typed[K]) => {
    setTyped((cur) => ({ ...cur, [k]: v }));
    // What is typed here wins over an earlier hand edit of the same box below.
    if (k === "profession") setOverrides((o) => { const n = { ...o }; delete n.profession; return n; });
    if (k === "destinationCountry") setOverrides((o) => { const n = { ...o }; delete n.destinationCountry; return n; });
  };
  const changeDraft = (d: Draft) => setOverrides((o) => {
    const n = { ...o };
    for (const k of Object.keys(d) as Array<keyof Draft>) if (d[k] !== draft[k]) n[k] = d[k] as never;
    return n;
  });

  function reset() {
    setItems([]); setTyped(emptyTyped()); setOverrides({}); setPicked({}); setNotice(null); setSteps([]); setCreatedId(null); setFormError(null); setErrors({}); idemKey.current = uid();
  }

  // ---- creating: the candidate first, then everything that belongs to it, one step at a time
  async function create() {
    if (!ready) return;
    setBusy(true); setFormError(null); setErrors({});
    const plan: Step[] = [{ key: "candidate", label: t.asst.step.candidate, state: "pending" }];
    readItems.forEach((it, i) => {
      const s = storage[i]!;
      if (s.as === "photo") plan.push({ key: `photo:${it.id}`, label: `${t.asst.step.photo}: ${it.file.name}`, state: "pending" });
      else if (s.as === "document") plan.push({ key: `doc:${it.id}`, label: f(t.asst.step.document, { name: it.file.name }), state: "pending" });
      else if (s.reason !== "user_skipped") plan.push({ key: `skip:${it.id}`, label: it.file.name, state: "skipped", message: t.asst.notStored[s.reason] });
    });
    // The same number can be added as a phone and as WhatsApp: the two lines must not read alike.
    for (const c of wanted) plan.push({ key: `contact:${c.id}`, label: f(t.asst.step.contact, { value: c.kind === "whatsapp" ? `${c.value} (WhatsApp)` : c.value }), state: "pending" });
    if (built.passport) plan.push({ key: "passport", label: t.asst.step.passport, state: "pending" });
    setSteps(plan);
    const mark = (key: string, state: StepState, message?: string) => setSteps((cur) => cur.map((s) => (s.key === key ? { ...s, state, ...(message ? { message } : {}) } : s)));

    let id = "";
    mark("candidate", "running");
    try {
      const c = await api<Candidate>("/api/v1/candidates", { method: "POST", idempotencyKey: idemKey.current, body: { legalEntityId: entityId, ...draftPayload(draft) } });
      id = c.id; mark("candidate", "ok");
    } catch (err) {
      const msg = errorMessage(t, err);
      mark("candidate", "failed", msg); setFormError(msg); setErrors(fieldErrors(err));
      // A request that failed validation was never stored, so a corrected retry may use a fresh key.
      if (Object.keys(fieldErrors(err)).length) idemKey.current = uid();
      setSteps((cur) => cur.map((s) => (s.state === "pending" ? { ...s, state: "skipped" } : s)));
      setBusy(false);
      return;
    }

    const attempt = async (key: string, run: () => Promise<unknown>) => {
      mark(key, "running");
      try { await run(); mark(key, "ok"); } catch (err) { mark(key, "failed", errorMessage(t, err)); }
    };
    for (let i = 0; i < readItems.length; i++) {
      const it = readItems[i]!, s = storage[i]!;
      if (s.as === "photo") await attempt(`photo:${it.id}`, () => apiUpload(`/api/v1/candidates/${id}/photo`, it.file, it.reading!.file.contentType));
      if (s.as === "document") {
        const qs = new URLSearchParams({ kind: s.kind, name: it.file.name, ...(s.kind === "passport_scan" && built.passport ? { expiresOn: built.passport.expiryDate } : {}) });
        await attempt(`doc:${it.id}`, () => apiUploadBinary(`/api/v1/candidates/${id}/documents?${qs}`, it.file));
      }
    }
    for (const c of wanted) {
      await attempt(`contact:${c.id}`, () => api(`/api/v1/candidates/${id}/contacts`, { method: "POST", idempotencyKey: uid(), body: { kind: c.kind, value: c.value, scope: "personal", isPrimary: c.isPrimary } }));
    }
    if (built.passport) {
      const p = built.passport;
      await attempt("passport", () => api(`/api/v1/candidates/${id}/passports`, { method: "POST", idempotencyKey: uid(), body: { number: p.number, issuingCountry: p.issuingCountry, expiryDate: p.expiryDate, expiryConfirmed: true, isCurrent: true } }));
    }
    setCreatedId(id);
    setBusy(false);
  }

  const failedSteps = steps.some((s) => s.state === "failed");
  const autoLabel = (r: Reading) => {
    const s = planStorage([r])[0]!;
    return s.as === "photo" ? t.asst.asPhoto : s.as === "document" ? t.asst.docKind[s.kind] : t.asst.skip;
  };
  const stateChip = (s: StepState) => <StatusChip tone={s === "ok" ? "success" : s === "failed" ? "danger" : s === "running" ? "info" : s === "skipped" ? "warning" : "neutral"}>{t.asst.state[s]}</StatusChip>;

  const content = (
    <div className="fixed inset-0 z-[60] print:hidden" onKeyDown={onKey}>
      <div className="absolute inset-0 bg-navy-950/50" onClick={close} aria-hidden />
      <section ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} data-testid="assistant-panel"
        className="absolute inset-y-0 end-0 flex w-full max-w-xl flex-col bg-white shadow-2xl outline-none sm:rounded-s-xl">
        <header className="flex items-center gap-3 border-b border-slate-200 px-4 py-3">
          <span className="grid size-9 place-items-center rounded-full bg-navy-900 text-gold-500"><Sparkles className="size-5" aria-hidden /></span>
          <h2 id={titleId} className="flex-1 text-lg font-semibold text-navy-900">{t.asst.title}</h2>
          <button type="button" onClick={close} aria-label={t.asst.close} className="grid size-11 place-items-center rounded text-slate-700 hover:bg-slate-100"><X className="size-5" aria-hidden /></button>
        </header>

        <div className="gb-scroll flex-1 space-y-5 overflow-y-auto p-4">
          <p className="text-sm text-slate-800">{t.asst.intro}</p>
          {status && !status.ocrAvailable
            ? <Alert tone="warning">{t.asst.noEngine}</Alert>
            : <Alert tone="info">{t.asst.privacy}{status ? <> {f(t.asst.engine, { engine: status.engine })}</> : null}</Alert>}
          <p className="text-xs text-slate-600">{t.asst.external}</p>

          {/* files */}
          <section aria-labelledby={`${titleId}-files`} className="space-y-3">
            <h3 id={`${titleId}-files`} className="text-sm font-semibold text-navy-900">{t.asst.files}</h3>
            <div onDragOver={(e) => { e.preventDefault(); if (!locked) setOver(true); }} onDragLeave={() => setOver(false)} onDrop={onDrop}
              className={cn("rounded-lg border-2 border-dashed p-4 text-center text-sm", over ? "border-navy-900 bg-brand-50" : "border-slate-300 bg-slate-50")}>
              <Upload className="mx-auto mb-1 size-6 text-slate-600" aria-hidden />
              <span className="text-slate-800">{t.asst.drop} </span>
              <label htmlFor={fileInputId} className={cn("cursor-pointer font-semibold text-navy-900 underline underline-offset-2", locked && "pointer-events-none opacity-50")}>{t.asst.choose}</label>
              <input id={fileInputId} type="file" multiple className="sr-only" aria-label={t.asst.files} disabled={locked} data-testid="assistant-files"
                accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
                onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ""; }} />
              <p className="mt-1 text-xs text-slate-600">{f(t.asst.limits, { n: MAX_FILES })}</p>
            </div>
            <p className="text-xs text-slate-600">{t.asst.videoNote}</p>
            {notice && <Alert tone="warning">{notice}</Alert>}

            {items.length > 0 && (
              <ul className="space-y-2" data-testid="assistant-file-list">
                {items.map((it) => {
                  const idx = readItems.findIndex((r) => r.id === it.id);
                  const s = idx >= 0 ? storage[idx] : undefined;
                  const Icon = it.state === "video" ? Video : it.file.type.startsWith("image/") ? ImageIcon : FileText;
                  return (
                    <li key={it.id} data-testid="assistant-file" className="rounded-md border border-slate-200 p-3">
                      <div className="flex items-start gap-2">
                        <Icon className="mt-0.5 size-5 shrink-0 text-slate-600" aria-hidden />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium text-slate-900" dir="auto">{it.file.name}</p>
                          <p className="text-xs text-slate-600" aria-live="polite">
                            {size(it.file.size)} · {it.state === "queued" ? t.asst.queued : it.state === "reading" ? <><Loader2 className="inline size-3 animate-spin" aria-hidden /> {t.asst.reading}</> : it.state === "failed" ? t.asst.failed : it.state === "video" ? t.asst.videoSkipped : it.state === "big" ? t.asst.tooBig : it.reading ? `${t.asst.detected}: ${t.asst.kind[it.reading.kind]}` : ""}
                          </p>
                        </div>
                        <button type="button" disabled={locked} onClick={() => setItems((cur) => cur.filter((x) => x.id !== it.id))} aria-label={`${t.asst.remove}: ${it.file.name}`}
                          className="grid size-9 shrink-0 place-items-center rounded text-slate-700 hover:bg-slate-100 disabled:opacity-50"><X className="size-4" aria-hidden /></button>
                      </div>
                      {it.state === "failed" && <p role="alert" className="mt-2 text-xs font-medium text-red-800">{it.error}</p>}
                      {it.state === "big" && <p role="alert" className="mt-2 text-xs font-medium text-red-800">{t.asst.tooBig}</p>}
                      {it.reading && (
                        <div className="mt-2 space-y-2">
                          {it.reading.problems.map((p) => t.asst.problems[p] ? <p key={p} className="text-xs text-amber-900">{t.asst.problems[p]}</p> : null)}
                          <Field label={t.asst.storeAs} htmlFor={`${fileInputId}-${it.id}`}>
                            <Select id={`${fileInputId}-${it.id}`} disabled={locked} value={it.choice} onChange={(e) => setItems((cur) => cur.map((x) => (x.id === it.id ? { ...x, choice: e.target.value as Choice } : x)))}>
                              <option value="auto">{t.asst.auto}: {autoLabel(it.reading)}</option>
                              <option value="photo">{t.asst.asPhoto}</option>
                              {DOC_KINDS.map((k) => <option key={k} value={k}>{t.asst.docKind[k]}</option>)}
                              <option value="skip">{t.asst.skip}</option>
                            </Select>
                          </Field>
                          {s && <p className={cn("text-xs", s.as === "skip" ? "text-amber-900" : "text-slate-700")}>
                            {s.as === "photo" ? f(t.asst.willStore, { what: t.asst.asPhoto }) : s.as === "document" ? f(t.asst.willStore, { what: t.asst.docKind[s.kind] }) : t.asst.notStored[s.reason]}
                          </p>}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* what the person knows */}
          <section aria-labelledby={`${titleId}-typed`} className="space-y-3">
            <h3 id={`${titleId}-typed`} className="text-sm font-semibold text-navy-900">{t.asst.typedTitle}</h3>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t.asst.email} htmlFor={`${titleId}-email`} error={tErr.email ? t.asst.badEmail : undefined}>
                <Input id={`${titleId}-email`} type="email" dir="ltr" autoComplete="off" disabled={locked} value={typed.email} aria-invalid={Boolean(tErr.email)} onChange={(e) => setTypedField("email", e.target.value)} />
              </Field>
              <Field label={t.asst.phone} htmlFor={`${titleId}-phone`} error={tErr.phone ? t.asst.badPhone : undefined}>
                <Input id={`${titleId}-phone`} type="tel" dir="ltr" autoComplete="off" placeholder="+355 68 123 4567" disabled={locked} value={typed.phone} aria-invalid={Boolean(tErr.phone)} onChange={(e) => setTypedField("phone", e.target.value)} />
              </Field>
            </div>
            <label className="flex min-h-11 items-center gap-2 text-sm text-slate-800">
              <input type="checkbox" className="size-4" disabled={locked || !typed.phone.trim()} checked={typed.whatsappSame} onChange={(e) => setTypedField("whatsappSame", e.target.checked)} />{t.asst.whatsapp}
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t.asst.profession} htmlFor={`${titleId}-prof`}>
                <Input id={`${titleId}-prof`} maxLength={120} autoComplete="off" disabled={locked} value={typed.profession} onChange={(e) => setTypedField("profession", e.target.value)} />
              </Field>
              <Field label={t.asst.destination} htmlFor={`${titleId}-dest`}>
                <Select id={`${titleId}-dest`} disabled={locked} value={typed.destinationCountry} onChange={(e) => setTypedField("destinationCountry", e.target.value)}>
                  <option value="">{t.person.notSet}</option>
                  {DESTINATION_CODES.map((c) => <option key={c} value={c}>{t.person.countries[c]}</option>)}
                </Select>
              </Field>
            </div>
          </section>

          {/* what was found */}
          <section aria-labelledby={`${titleId}-found`} className="space-y-3">
            <h3 id={`${titleId}-found`} className="text-sm font-semibold text-navy-900">{t.asst.foundTitle}</h3>
            {ORDER.every((k) => !built.found[k]) ? <p className="text-sm text-slate-600">{t.asst.foundNone}</p> : (
              <ul className="space-y-1.5" data-testid="assistant-found">
                {ORDER.filter((k) => built.found[k]).map((k) => {
                  const st = fieldState(built.found[k], draft[k]);
                  return (
                    <li key={k} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                      <span className="text-slate-700">{fieldLabel(t, k)}:</span>
                      <span className="font-medium text-slate-900" dir="auto">{showValue(t, k, built.found[k]!.value)}</span>
                      <StatusChip tone={BADGE_TONE[st]}>{t.asst.badge[st === "empty" ? "edited" : st]}</StatusChip>
                    </li>
                  );
                })}
              </ul>
            )}
            {built.conflicts.map((c, i) => (
              <Alert key={i} tone="warning">{f(t.asst.conflict, { field: fieldLabel(t, c.field), kept: showValue(t, c.field, c.kept.value), keptFrom: c.kept.from === "typed" ? t.asst.badge.typed : c.kept.from, otherFrom: c.other.from === "typed" ? t.asst.badge.typed : c.other.from, other: showValue(t, c.field, c.other.value) })}</Alert>
            ))}
            {built.notes.map((n, i) => <Alert key={i} tone="info">{f(t.asst.notes[n.code], { value: n.value })}</Alert>)}
          </section>

          {/* the draft, editable */}
          <section aria-labelledby={`${titleId}-draft`} className="space-y-4">
            <h3 id={`${titleId}-draft`} className="text-sm font-semibold text-navy-900">{t.asst.draftTitle}</h3>
            {entities && entities.length > 1 && (
              <Field label={t.cand.entity} htmlFor={`${titleId}-entity`}>
                <Select id={`${titleId}-entity`} disabled={locked} value={entityId} onChange={(e) => setEntityId(e.target.value)}>
                  <option value="" disabled>—</option>
                  {entities.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </Select>
              </Field>
            )}
            <CandidateFields value={draft} onChange={changeDraft} errors={errors} disabled={locked} idPrefix="asst-" />
            {!canCreate(draft) && <p className="text-xs text-slate-700">{t.asst.needNames}</p>}
          </section>

          {/* contacts and the passport record */}
          {(contacts.length > 0 || built.passport) && (
            <section aria-labelledby={`${titleId}-contacts`} className="space-y-2">
              <h3 id={`${titleId}-contacts`} className="text-sm font-semibold text-navy-900">{t.asst.contactsTitle}</h3>
              <ul className="space-y-1.5" data-testid="assistant-contacts">
                {contacts.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center gap-2 text-sm">
                    {c.source === "file" && <input type="checkbox" className="size-4" aria-label={`${c.value}`} disabled={locked} checked={picked[c.id] === true} onChange={(e) => setPicked((p) => ({ ...p, [c.id]: e.target.checked }))} />}
                    <span className="text-slate-700">{c.kind === "email" ? t.asst.email : c.kind === "phone" ? t.asst.phone : "WhatsApp"}:</span>
                    <span className="font-medium text-slate-900" dir="ltr">{c.value}</span>
                    <span className="text-xs text-slate-600">{c.source === "typed" ? t.asst.contactTyped : f(t.asst.contactFromFile, { file: c.from })}</span>
                  </li>
                ))}
              </ul>
              {built.passport && <p className="text-xs text-slate-700" data-testid="assistant-passport">{f(t.asst.passportRecord, { last4: built.passport.number.slice(-4), date: isoToDisplay(built.passport.expiryDate, "date") })}</p>}
            </section>
          )}

          {/* the result of pressing Create */}
          {steps.length > 0 && (
            <section ref={stepsRef} aria-label={t.asst.create} className="space-y-2" aria-live="polite" data-testid="assistant-steps">
              <ul className="space-y-1.5">
                {steps.map((s) => (
                  <li key={s.key} className="flex flex-wrap items-center gap-2 text-sm">
                    {stateChip(s.state)}<span className="min-w-0 break-words text-slate-900" dir="auto">{s.label}</span>
                    {s.message && <span className="w-full text-xs text-slate-700">{s.message}</span>}
                  </li>
                ))}
              </ul>
              {formError && <Alert tone="danger">{formError}</Alert>}
              {createdId && <Alert tone={failedSteps ? "warning" : "success"}>{failedSteps ? t.asst.partial : t.asst.done}</Alert>}
            </section>
          )}
        </div>

        <footer className="flex flex-row-reverse gap-2 border-t border-slate-200 p-3 sm:justify-start sm:p-4">
          {createdId ? (
            <>
              <Button variant="ghost" onClick={reset} className="w-full sm:w-auto">{t.asst.another}</Button>
              <Link href={`/candidates/${createdId}`} onClick={() => setOpen(false)} className="inline-flex min-h-11 w-full items-center justify-center rounded-md bg-navy-900 px-4 text-sm font-semibold text-white hover:bg-navy-950 sm:w-auto" data-testid="assistant-open-candidate">{t.asst.openCandidate}</Link>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={reset} disabled={busy || (items.length === 0 && steps.length === 0)} className="w-full sm:w-auto">{t.asst.clear}</Button>
              <Button onClick={() => void create()} loading={busy} disabled={!ready} className="w-full sm:w-auto" data-testid="assistant-create">{busy ? t.asst.creating : t.asst.create}</Button>
            </>
          )}
        </footer>
      </section>
    </div>
  );

  return (
    <>
      <button ref={launcher} type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" data-testid="assistant-launcher"
        className="fixed bottom-4 end-4 z-30 inline-flex min-h-12 items-center gap-2 rounded-full bg-navy-900 px-4 text-sm font-semibold text-white shadow-lg hover:bg-navy-950 print:hidden">
        <Sparkles className="size-5 text-gold-500" aria-hidden />{t.asst.open}
      </button>
      {open && typeof document !== "undefined" ? createPortal(<div dir={dirOf(locale)}>{content}</div>, document.body) : null}
    </>
  );
}
