"use client";
import { useState, type FormEvent } from "react";
import Link from "next/link";
import { Alert, Button, Field, Input, Select } from "@globe-bridge/ui";
import { CheckCircle2 } from "lucide-react";
import { INTERESTS, type Dict, type Interest, type Locale } from "@/lib/content";

type Errors = Record<string, string>;

export function InquiryForm({ locale, d, initialInterest, initialMessage = "" }: { locale: Locale; d: Dict; initialInterest: Interest; initialMessage?: string }) {
  const c = d.contact;
  const [state, setState] = useState({ interest: initialInterest as string, fullName: "", email: "", phone: "", country: "", nationality: "", message: initialMessage.slice(0, 1000), consent: false, website: "" });
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Errors>({});
  const set = (k: keyof typeof state) => (e: { target: { value: string } }) => setState((s) => ({ ...s, [k]: e.target.value }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null); setFields({});
    if (!state.consent) { setError(c.errors.consent); return; }
    setBusy(true);
    try {
      const res = await fetch("/api/v1/public/inquiries", {
        method: "POST", headers: { "content-type": "application/json", "x-gb-csrf": "1" },
        body: JSON.stringify({ interest: state.interest, fullName: state.fullName, email: state.email, phone: state.phone, country: state.country, residenceCountry: state.country, nationality: state.nationality, message: state.message, locale, consent: true, website: state.website }),
      });
      if (res.status === 202) { setDone(true); return; }
      const body = await res.json().catch(() => null);
      if (res.status === 429) setError(c.errors.rate);
      else if (res.status === 422) {
        setError(c.errors.validation);
        setFields(Object.fromEntries(((body?.error?.issues ?? []) as Array<{ path: string; message: string }>).map((i) => [i.path, c.errors.validation])));
      } else setError(c.errors.generic);
    } catch {
      setError(c.errors.network);
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <div role="status" className="rounded-lg border border-green-200 bg-green-50 p-6 text-green-900">
        <p className="flex items-center gap-2 text-lg font-semibold"><CheckCircle2 className="size-6" aria-hidden />{c.success}</p>
        <p className="mt-2 text-sm">{c.successNote}</p>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-5" noValidate>
      {error && <Alert tone="danger">{error}</Alert>}
      <Field label={`${c.interest} *`} htmlFor="interest" error={fields["interest"]}>
        <Select id="interest" required value={state.interest} onChange={set("interest")}>
          {INTERESTS.map((i) => <option key={i} value={i}>{c.interests[i]}</option>)}
        </Select>
      </Field>
      <div className="grid gap-5 sm:grid-cols-2">
        <Field label={`${c.name} *`} htmlFor="fullName" error={fields["fullName"]}>
          <Input id="fullName" required minLength={2} maxLength={120} autoComplete="name" value={state.fullName} onChange={set("fullName")} aria-invalid={Boolean(fields["fullName"])} />
        </Field>
        <Field label={`${c.email} *`} htmlFor="email" error={fields["email"]}>
          <Input id="email" type="email" required maxLength={254} autoComplete="email" inputMode="email" dir="ltr" value={state.email} onChange={set("email")} aria-invalid={Boolean(fields["email"])} />
        </Field>
        <Field label={c.phone} htmlFor="phone" error={fields["phone"]}>
          <Input id="phone" type="tel" maxLength={24} autoComplete="tel" dir="ltr" placeholder="+355 …" value={state.phone} onChange={set("phone")} aria-invalid={Boolean(fields["phone"])} />
        </Field>
        <Field label={c.country} htmlFor="country" error={fields["country"]}>
          <Input id="country" maxLength={80} autoComplete="country-name" value={state.country} onChange={set("country")} />
        </Field>
        <Field label={c.nationality} htmlFor="nationality" error={fields["nationality"]}>
          <Input id="nationality" maxLength={80} value={state.nationality} onChange={set("nationality")} />
        </Field>
      </div>
      <Field label={c.message} htmlFor="message" error={fields["message"]}>
        <textarea id="message" rows={5} maxLength={1000} value={state.message} onChange={set("message")}
          className="block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-navy-900" />
      </Field>

      {/* Honeypot: hidden from people and assistive tech; bots that fill it are silently discarded server-side. */}
      <div aria-hidden className="absolute -start-[9999px] h-0 w-0 overflow-hidden">
        <label>Website<input tabIndex={-1} autoComplete="off" value={state.website} onChange={set("website")} /></label>
      </div>

      <label className="flex items-start gap-3 text-sm text-slate-800">
        <input type="checkbox" required checked={state.consent} onChange={(e) => setState((s) => ({ ...s, consent: e.target.checked }))} className="mt-1 size-5 shrink-0 accent-navy-900" />
        <span>{c.consent}{" "}<Link href={`/${locale}/privacy`} className="font-medium text-navy-900 underline underline-offset-2" target="_blank">{c.consentLink}</Link> *</span>
      </label>

      <Button type="submit" loading={busy} className="w-full sm:w-auto">{busy ? c.sending : c.submit}</Button>
    </form>
  );
}
