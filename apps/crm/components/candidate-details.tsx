"use client";
import { patch } from "@/lib/patch";
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Alert, Button, Card, Field, Input, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { Eye, EyeOff, Mail, MessageCircle, Phone, Plus } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { ConfirmButton } from "@/components/confirm-button";
import { DateInput } from "@/components/date-input";
import {
  countryName, RELATIONS,
  addYears, age, passportCountries, passportTone, PASSPORT_SUGGESTED_YEARS,
  type CandidateContact, type CandidateDetails as Details, type ContactKind, type FamilyMember, type Passport, type Relation,
} from "@/lib/details";

/**
 * Contacts, passports and family of one candidate. Visibility and every rule (who may edit, reveal a number or
 * check a passport; duplicates; one current passport) live in the API and the database. This component shows what
 * the server returns and offers only the actions the server says this user may take on THIS candidate.
 */
/** onPassportsChanged: the current passport's expiry is copied onto the candidate, so the page refreshes it. */
/** onChanged: after any saved change (contacts, passports, family can create a duplicate match). */
export function CandidateDetails({ candidateId, onPassportsChanged, onChanged }: { candidateId: string; onPassportsChanged?: () => void; onChanged?: () => void }) {
  const { t } = useI18n();
  const [d, setD] = useState<Details | null>(null);
  const [error, setError] = useState<string | null>(null);
  const base = `/api/v1/candidates/${candidateId}`;

  const load = useCallback(async () => {
    try { setD(await api<Details>(`${base}/details`)); setError(null); } catch (e) { setError(errorMessage(t, e)); }
  }, [base, t]);
  useEffect(() => { void load(); }, [load]);

  if (!d) return error ? <Alert tone="danger">{error}</Alert> : <div role="status" aria-label={t.common.loading}><Skeleton className="h-40" /></div>;
  return (
    <>
      <ContactsCard base={base} items={d.contacts} canEdit={d.can.edit} reload={async () => { await load(); onChanged?.(); }} />
      <PassportsCard base={base} items={d.passports} can={d.can} reload={async () => { await load(); onPassportsChanged?.(); onChanged?.(); }} />
      <FamilyCard base={base} items={d.family} canEdit={d.can.edit} reload={load} />
    </>
  );
}

// ---- shared plumbing -----------------------------------------------------------------------------------------------

/** Runs a create/update against the API with one idempotency key per open form, and reports the outcome. */
function useAction(reload: () => Promise<void>) {
  const { t } = useI18n();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const run = async (tag: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(tag); setError(null); setErrors({}); setNotice(null);
    try { await fn(); setNotice(ok); await reload(); return true; }
    catch (e) {
      setError(errorMessage(t, e)); setErrors(fieldErrors(e));
      if (e instanceof ApiError && e.code === "conflict.version") await reload();
      return false;
    } finally { setBusy(null); }
  };
  return { busy, error, errors, notice, run };
}

function Section({ title, testid, action, error, notice, children }: { title: string; testid: string; action?: ReactNode; error: string | null; notice: string | null; children: ReactNode }) {
  return (
    <Card className="p-4 sm:p-6" data-testid={testid}>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold text-navy-900">{title}</h2>
        {action}
      </div>
      {error && <div className="mb-3"><Alert tone="danger">{error}</Alert></div>}
      {notice && <div className="mb-3"><Alert tone="success">{notice}</Alert></div>}
      {children}
    </Card>
  );
}

const AddButton = ({ label, onClick }: { label: string; onClick: () => void }) => (
  <Button variant="secondary" onClick={onClick}><Plus className="size-4" aria-hidden />{label}</Button>
);

const FormBox = ({ onSubmit, children }: { onSubmit: (e: FormEvent) => void; children: ReactNode }) => (
  <form onSubmit={onSubmit} noValidate className="mb-4 space-y-3 rounded-md border border-slate-200 bg-slate-50 p-3 sm:p-4">{children}</form>
);

const Check = ({ id, label, checked, onChange }: { id: string; label: string; checked: boolean; onChange: (v: boolean) => void }) => (
  <label htmlFor={id} className="flex min-h-11 items-center gap-2 text-sm text-slate-800">
    <input id={id} type="checkbox" className="size-4" checked={checked} onChange={(e) => onChange(e.target.checked)} />{label}
  </label>
);

// ---- contacts ------------------------------------------------------------------------------------------------------

const KIND_ICON: Record<ContactKind, typeof Phone> = { phone: Phone, whatsapp: MessageCircle, email: Mail };

function ContactsCard({ base, items, canEdit, reload }: { base: string; items: CandidateContact[]; canEdit: boolean; reload: () => Promise<void> }) {
  const { t, f } = useI18n();
  const a = useAction(reload);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ kind: "phone" as ContactKind, value: "", scope: "personal", isPrimary: false });
  const key = useRef<string>("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    key.current ||= crypto.randomUUID();
    const ok = await a.run("add", () => api(`${base}/contacts`, { method: "POST", idempotencyKey: key.current, body: form }), t.det.added);
    if (ok) { setOpen(false); key.current = ""; setForm({ kind: "phone", value: "", scope: "personal", isPrimary: false }); }
  };
  const change = (c: CandidateContact, body: object) =>
    a.run(c.id, () => api(`${base}/contacts/${c.id}`, { method: "PATCH", body: { version: c.version, ...body } }), "archived" in body ? t.det.removed : t.det.added);

  return (
    <Section title={t.det.contacts} testid="contacts" error={a.error} notice={a.notice}
      action={canEdit && !open ? <AddButton label={t.det.addContact} onClick={() => { setOpen(true); key.current = ""; }} /> : undefined}>
      {open && (
        <FormBox onSubmit={submit}>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label={t.det.kind} htmlFor="ct-kind">
              <Select id="ct-kind" value={form.kind} onChange={(e) => setForm(patch({ kind: e.target.value as ContactKind }))}>
                {(["phone", "whatsapp", "email"] as const).map((k) => <option key={k} value={k}>{t.det.kinds[k]}</option>)}
              </Select>
            </Field>
            <div className="sm:col-span-2">
              <Field label={t.det.value} htmlFor="ct-value" hint={form.kind === "email" ? undefined : t.det.valueHint} error={a.errors["value"]}>
                <Input id="ct-value" required dir="ltr" inputMode={form.kind === "email" ? "email" : "tel"} autoComplete="off" maxLength={254}
                  value={form.value} onChange={(e) => setForm(patch({ value: e.target.value }))} />
              </Field>
            </div>
            <Field label={t.det.scope} htmlFor="ct-scope">
              <Select id="ct-scope" value={form.scope} onChange={(e) => setForm(patch({ scope: e.target.value }))}>
                <option value="personal">{t.det.scopes["personal"]}</option><option value="agency_official">{t.det.scopes["agency_official"]}</option>
              </Select>
            </Field>
            <div className="sm:col-span-2 sm:self-end"><Check id="ct-primary" label={t.det.makePrimary} checked={form.isPrimary} onChange={(v) => setForm(patch({ isPrimary: v }))} /></div>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>{t.common.cancel}</Button>
            <Button type="submit" loading={a.busy === "add"} disabled={form.value.trim().length < 3}>{t.det.add}</Button>
          </div>
        </FormBox>
      )}
      {items.length === 0 ? <p className="text-sm text-slate-600">{t.det.noContacts}</p> : (
        <ul className="divide-y divide-slate-100">
          {items.map((c) => {
            const Icon = KIND_ICON[c.kind];
            return (
              <li key={c.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between" data-testid="contact">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2">
                    <Icon className="size-4 text-slate-500" aria-hidden /><span className="sr-only">{t.det.kinds[c.kind]}:</span>
                    <span dir="ltr" className="ltr-iso font-medium text-navy-900">{c.value}</span>
                    {c.isPrimary && <StatusChip tone="info">{t.det.primary}</StatusChip>}
                    {c.scope === "agency_official" && <StatusChip tone="neutral">{t.det.scopes["agency_official"]}</StatusChip>}
                  </p>
                  {c.otherCandidatesWithSameValue > 0 && <p className="mt-1 text-sm text-amber-800">{f(t.det.sameValue, { n: c.otherCandidatesWithSameValue })}</p>}
                  {c.possibleDuplicateElsewhere && <p className="mt-1 text-sm text-amber-800">{t.errors["duplicate.possible"]}</p>}
                </div>
                {canEdit && (
                  <div className="flex flex-wrap gap-1 sm:justify-end">
                    {!c.isPrimary && <Button size="sm" variant="ghost" loading={a.busy === c.id} onClick={() => change(c, { isPrimary: true })}>{t.det.makePrimary}</Button>}
                    <ConfirmButton label={t.det.archive} confirm={t.det.archiveConfirm} onConfirm={() => change(c, { archived: true })} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

// ---- passports -----------------------------------------------------------------------------------------------------

function PassportsCard({ base, items, can, reload }: { base: string; items: Passport[]; can: Details["can"]; reload: () => Promise<void> }) {
  const { t, f, locale } = useI18n();
  const a = useAction(reload);
  const empty = { number: "", issuingCountry: "AL", authority: "", issueDate: "", expiryDate: "", expirySuggested: false, expiryChecked: false, recheck: false };
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(empty);
  const [shown, setShown] = useState<Record<string, string>>({});
  const today = new Date().toISOString().slice(0, 10);
  // Issue date typed: suggest an expiry 5 calendar years later, unless the expiry was typed by hand (then ask to re-check it).
  const setIssue = (v: string) => setForm((fm) => {
    if (!fm.expiryDate || fm.expirySuggested) {
      const next = v ? addYears(v, PASSPORT_SUGGESTED_YEARS) : "";
      return { ...fm, issueDate: v, expiryDate: next, expirySuggested: Boolean(next), expiryChecked: false, recheck: false };
    }
    return { ...fm, issueDate: v, recheck: Boolean(v) && v !== fm.issueDate };
  });
  const key = useRef<string>("");
  const day = (iso: string) => new Intl.DateTimeFormat(locale === "ar" ? "ar-u-nu-latn" : "en-GB", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    key.current ||= crypto.randomUUID();
    const body = { number: form.number, issuingCountry: form.issuingCountry, authority: form.authority || null, issueDate: form.issueDate || null,
      expiryDate: form.expiryDate, expiryConfirmed: !form.expirySuggested || form.expiryChecked };
    const ok = await a.run("add", () => api(`${base}/passports`, { method: "POST", idempotencyKey: key.current, body }), t.det.added);
    if (ok) { setOpen(false); key.current = ""; setForm(empty); }
    else key.current = ""; // refused requests are not stored; the next try is a new request
  };
  const change = (p: Passport, body: object) =>
    a.run(p.id, () => api(`${base}/passports/${p.id}`, { method: "PATCH", body: { version: p.version, ...body } }), "archived" in body ? t.det.removed : t.det.added);
  const reveal = (p: Passport) =>
    a.run(`show-${p.id}`, async () => {
      const r = await api<{ number: string }>(`${base}/passports/${p.id}/number`);
      setShown((s) => ({ ...s, [p.id]: r.number }));
    }, t.det.revealNote);

  return (
    <Section title={t.det.passports} testid="passports" error={a.error} notice={a.notice}
      action={can.edit && !open ? <AddButton label={t.det.addPassport} onClick={() => { setOpen(true); key.current = ""; }} /> : undefined}>
      {open && (
        <FormBox onSubmit={submit}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t.det.number} htmlFor="pp-number" hint={t.det.numberNote} error={a.errors["number"]}>
              <Input id="pp-number" required dir="ltr" autoComplete="off" spellCheck={false} maxLength={40} className="font-mono uppercase"
                value={form.number} onChange={(e) => setForm(patch({ number: e.target.value }))} />
            </Field>
            <Field label={t.det.issuingCountry} htmlFor="pp-country">
              <Select id="pp-country" value={form.issuingCountry} onChange={(e) => setForm(patch({ issuingCountry: e.target.value }))}>
                {passportCountries(locale).map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
              </Select>
            </Field>
            <Field label={t.det.issueDate} htmlFor="pp-issue" error={a.errors["issueDate"]}>
              <DateInput id="pp-issue" value={form.issueDate} onChange={(e) => setIssue(e.target.value)} />
            </Field>
            <Field label={t.det.expiryDate} htmlFor="pp-expiry" hint={t.det.expiryHint} error={a.errors["expiryDate"]}>
              <DateInput id="pp-expiry" required value={form.expiryDate}
                onChange={(e) => setForm(patch({ expiryDate: e.target.value, expirySuggested: false, expiryChecked: false, recheck: false }))} />
            </Field>
            {form.expirySuggested && form.expiryDate && (
              <div className="sm:col-span-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" data-testid="expiry-suggested">
                <p>{t.det.expirySuggestedNote}</p>
                <Check id="pp-expiry-ok" label={t.det.expiryMatches} checked={form.expiryChecked} onChange={(v) => setForm(patch({ expiryChecked: v }))} />
              </div>
            )}
            {form.recheck && <p className="sm:col-span-2 text-sm text-amber-900" role="status">{t.det.expiryRecheck}</p>}
            {form.expiryDate && form.expiryDate < today && <p className="sm:col-span-2 text-sm font-medium text-red-700" role="alert">{t.det.expiryPast}</p>}
            <Field label={t.det.authority} htmlFor="pp-authority">
              <Input id="pp-authority" dir="auto" maxLength={120} value={form.authority} onChange={(e) => setForm(patch({ authority: e.target.value }))} />
            </Field>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>{t.common.cancel}</Button>
            <Button type="submit" loading={a.busy === "add"} disabled={form.number.trim().length < 5 || !form.expiryDate}>{t.det.add}</Button>
          </div>
        </FormBox>
      )}
      {items.length === 0 ? <p className="text-sm text-slate-600">{t.det.noPassports}</p> : (
        <ul className="divide-y divide-slate-100">
          {items.map((p) => (
            <li key={p.id} className="py-3" data-testid="passport">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 space-y-1">
                  <p className="flex flex-wrap items-center gap-2">
                    <span dir="ltr" className="ltr-iso font-mono font-medium text-navy-900" data-testid="passport-number">{shown[p.id] ?? p.numberMasked}</span>
                    <span className="text-sm text-slate-700">{countryName(p.issuingCountry, locale)}</span>
                    <StatusChip tone={p.isCurrent ? "info" : "neutral"}>{p.isCurrent ? t.det.current : t.det.older}</StatusChip>
                  </p>
                  <p className="flex flex-wrap items-center gap-2 text-sm">
                    <StatusChip tone={passportTone(p)}>{p.expired ? t.det.expired : p.expiresSoon ? t.det.expiresSoon : t.det.statuses[p.verificationStatus]}</StatusChip>
                    {(p.expired || p.expiresSoon) && <span className="text-slate-700">{t.det.statuses[p.verificationStatus]}</span>}
                    <span className="text-slate-600">{f(t.det.validUntil, { date: day(p.expiryDate) })}</span>
                    {!p.expiryConfirmed && <StatusChip tone="attention"><span data-testid="expiry-unconfirmed">{t.det.expiryUnconfirmed}</span></StatusChip>}
                    {p.authority && <span dir="auto" className="text-slate-500">· {p.authority}</span>}
                  </p>
                </div>
                <div className="flex flex-wrap gap-1 sm:justify-end">
                  {can.revealPassportNumber && (shown[p.id]
                    ? <Button size="sm" variant="ghost" onClick={() => setShown(({ [p.id]: _, ...rest }) => rest)}><EyeOff className="size-4" aria-hidden />{t.det.hide}</Button>
                    : <Button size="sm" variant="ghost" loading={a.busy === `show-${p.id}`} onClick={() => reveal(p)}><Eye className="size-4" aria-hidden />{t.det.show}</Button>)}
                  {can.edit && !p.expiryConfirmed && (
                    <Button size="sm" variant="secondary" loading={a.busy === p.id} onClick={() => change(p, { expiryConfirmed: true })}>{t.det.confirmExpiry}</Button>
                  )}
                  {can.verifyPassport && p.verificationStatus === "unverified" && (
                    <>
                      <Button size="sm" variant="secondary" loading={a.busy === p.id} onClick={() => change(p, { verificationStatus: "verified" })}>{t.det.verify}</Button>
                      <Button size="sm" variant="ghost" onClick={() => change(p, { verificationStatus: "rejected" })}>{t.det.rejectPassport}</Button>
                    </>
                  )}
                  {can.verifyPassport && p.verificationStatus !== "unverified" && (
                    <Button size="sm" variant="ghost" loading={a.busy === p.id} onClick={() => change(p, { verificationStatus: "unverified" })}>{t.det.unverify}</Button>
                  )}
                  {can.edit && <ConfirmButton label={t.det.archive} confirm={t.det.archiveConfirm} onConfirm={() => change(p, { archived: true })} />}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

// ---- family --------------------------------------------------------------------------------------------------------

function FamilyCard({ base, items, canEdit, reload }: { base: string; items: FamilyMember[]; canEdit: boolean; reload: () => Promise<void> }) {
  const { t, f, locale } = useI18n();
  const a = useAction(reload);
  const empty = { relation: "child" as Relation, givenNames: "", familyName: "", dob: "", birthPlace: "", gender: "unknown", inCare: false, asPrinted: false };
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(empty);
  const key = useRef<string>("");
  const day = (iso: string) => new Intl.DateTimeFormat(locale === "ar" ? "ar-u-nu-latn" : "en-GB", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    key.current ||= crypto.randomUUID();
    const body = { ...form, familyName: form.familyName || null, dob: form.dob || null, birthPlace: form.birthPlace || null };
    const ok = await a.run("add", () => api(`${base}/family`, { method: "POST", idempotencyKey: key.current, body }), t.det.added);
    if (ok) { setOpen(false); setForm(empty); }
    key.current = "";
  };
  const change = (m: FamilyMember, body: object) =>
    a.run(m.id, () => api(`${base}/family/${m.id}`, { method: "PATCH", body: { version: m.version, ...body } }), t.det.removed);

  return (
    <Section title={t.det.family} testid="family" error={a.error} notice={a.notice}
      action={canEdit && !open ? <AddButton label={t.det.addFamily} onClick={() => { setOpen(true); key.current = ""; }} /> : undefined}>
      {open && (
        <FormBox onSubmit={submit}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t.det.relation} htmlFor="fm-relation">
              <Select id="fm-relation" value={form.relation} onChange={(e) => setForm(patch({ relation: e.target.value as Relation }))}>
                {RELATIONS.map((r) => <option key={r} value={r}>{t.det.relations[r]}</option>)}
              </Select>
            </Field>
            <Field label={t.det.gender} htmlFor="fm-gender">
              <Select id="fm-gender" value={form.gender} onChange={(e) => setForm(patch({ gender: e.target.value }))}>
                <option value="unknown">{t.common.unknown}</option><option value="male">{t.common.male}</option><option value="female">{t.common.female}</option>
              </Select>
            </Field>
            <Field label={t.det.givenNames} htmlFor="fm-given" error={a.errors["givenNames"]}>
              <Input id="fm-given" required dir="auto" maxLength={120} value={form.givenNames} onChange={(e) => setForm(patch({ givenNames: e.target.value }))} />
            </Field>
            <Field label={t.det.familyName} htmlFor="fm-family">
              <Input id="fm-family" dir="auto" maxLength={120} value={form.familyName} onChange={(e) => setForm(patch({ familyName: e.target.value }))} />
            </Field>
            <Field label={t.det.dob} htmlFor="fm-dob" error={a.errors["dob"]}>
              <DateInput id="fm-dob" value={form.dob} onChange={(e) => setForm(patch({ dob: e.target.value }))} />
            </Field>
            <Field label={t.det.birthPlace} htmlFor="fm-place">
              <Input id="fm-place" dir="auto" maxLength={120} value={form.birthPlace} onChange={(e) => setForm(patch({ birthPlace: e.target.value }))} />
            </Field>
          </div>
          <Check id="fm-care" label={t.det.inCare} checked={form.inCare} onChange={(v) => setForm(patch({ inCare: v }))} />
          <Check id="fm-printed" label={t.det.asPrinted} checked={form.asPrinted} onChange={(v) => setForm(patch({ asPrinted: v }))} />
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>{t.common.cancel}</Button>
            <Button type="submit" loading={a.busy === "add"} disabled={!form.givenNames.trim()}>{t.det.add}</Button>
          </div>
        </FormBox>
      )}
      {items.length === 0 ? <p className="text-sm text-slate-600">{t.det.noFamily}</p> : (
        <ul className="divide-y divide-slate-100">
          {items.map((m) => {
            const years = age(m.dob);
            return (
              <li key={m.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between" data-testid="family-member">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-slate-600">{t.det.relations[m.relation]}</span>
                    <span dir="auto" className="font-medium text-navy-900">{m.givenNames}{m.familyName ? ` ${m.familyName}` : ""}</span>
                    {m.inCare && <StatusChip tone="info">{t.det.dependent}</StatusChip>}
                  </p>
                  {(m.dob || m.birthPlace) && (
                    <p className="text-sm text-slate-600">
                      {m.dob && <>{day(m.dob)}{years !== null && <> ({f(t.det.years, { n: years })})</>}</>}
                      {m.dob && m.birthPlace && " · "}{m.birthPlace && <span dir="auto">{m.birthPlace}</span>}
                    </p>
                  )}
                </div>
                {canEdit && <ConfirmButton label={t.det.archive} confirm={t.det.archiveConfirm} onConfirm={() => change(m, { archived: true })} />}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}
