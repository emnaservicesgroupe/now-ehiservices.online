"use client";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { Alert, Button, Field, Input, Select, Skeleton } from "@globe-bridge/ui";
import { CheckCircle2, Copy, FileUp, Trash2 } from "lucide-react";
import { countryOptions } from "@/lib/countries";
import type { Dict, Locale } from "@/lib/content";

// The public application. The applicant works on a DRAFT kept on our server and reachable only through a private code (kept in this
// browser and in the link). Every step is saved; the server re-checks everything when the application is sent, so this screen only
// guides. Nothing here decides what is required: the list comes from the server.

const STORE = "gb-application-code";
const MAX_FILE = 10 * 1024 * 1024;
const ROUTES = ["albania_inside", "albania_abroad", "romania", "canada_job_search", "tourist_visa"] as const;

type Doc = { id: string; kind: string; name: string; size: number };
type Missing = { fields: string[]; documents: string[]; invalid: string[] };
type View = { reference: string; route: string; status: string; data: Record<string, string | number>; documents: Doc[]; missing: Missing; expiresAt: string };
type Requirements = { fields: { name: string; required: boolean }[]; documents: { kind: string; required: boolean; accepts: string[] }[] };
type Failure = { status: number; code?: string; issues?: { path: string; message: string }[]; missing?: Missing };

const ACCEPT: Record<string, string> = { pdf: ".pdf,application/pdf", jpg: ".jpg,.jpeg,image/jpeg", png: ".png,image/png" };

async function call<T>(method: string, url: string, body?: unknown, raw?: File): Promise<T> {
  const headers: Record<string, string> = { "x-gb-csrf": "1" };
  let payload: BodyInit | undefined;
  if (raw) { headers["content-type"] = "application/octet-stream"; payload = raw; }
  else if (body !== undefined) { headers["content-type"] = "application/json"; payload = JSON.stringify(body); }
  let res: Response;
  try { res = await fetch(url, { method, headers, body: payload ?? null }); } catch { throw { status: 0 } satisfies Failure; }
  const json = await res.json().catch(() => null);
  if (!res.ok) throw { status: res.status, code: json?.error?.code, issues: json?.error?.issues, missing: json?.error?.missing } satisfies Failure;
  return json as T;
}

export function ApplicationForm({ locale, d }: { locale: Locale; d: Dict }) {
  const a = d.apply;
  const countries = useMemo(() => countryOptions(locale), [locale]);
  const [ready, setReady] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [reqs, setReqs] = useState<Requirements | null>(null);
  const [step, setStep] = useState(0);
  const [form, setForm] = useState<Record<string, string>>({});
  const [route, setRoute] = useState<string>("albania_abroad");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [consent, setConsent] = useState(false);
  const [website, setWebsite] = useState("");
  const [done, setDone] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const explain = useCallback((f: Failure): string => {
    if (f.status === 0) return a.errors["network"]!;
    if (f.status === 429) return a.errors["rate"]!;
    if (f.code && a.errors[f.code]) return a.errors[f.code]!;
    if (f.status === 422) return a.errors["validation"]!;
    return a.errors["generic"]!;
  }, [a]);
  const fail = useCallback((f: Failure) => {
    setError(explain(f));
    if (f.issues) setFieldErrors(Object.fromEntries(f.issues.map((i) => [i.path.split(".").pop() ?? i.path, a.errors["validation"]!])));
  }, [a, explain]);

  const adopt = useCallback((v: View) => {
    setView(v);
    setForm(Object.fromEntries(Object.entries(v.data).map(([k, x]) => [k, String(x)])));
  }, []);

  // Come back to a saved application: the code is in the link (#code) or in this browser.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const preset = params.get("route");
    if (preset && (ROUTES as readonly string[]).includes(preset)) setRoute(preset);
    const saved = window.location.hash.slice(1) || window.localStorage.getItem(STORE);
    if (!saved) { setReady(true); return; }
    call<View>("GET", `/api/v1/public/application-drafts/${encodeURIComponent(saved)}`)
      .then((v) => {
        if (v.status === "submitted") { window.localStorage.removeItem(STORE); setDone(v.reference); return; }
        setCode(saved); window.localStorage.setItem(STORE, saved); adopt(v); setStep(1);
      })
      .catch(() => { window.localStorage.removeItem(STORE); setNotice(a.resumeFailed); })
      .finally(() => setReady(true));
  }, [a, adopt]);

  useEffect(() => {
    if (!view) return;
    call<Requirements>("GET", `/api/v1/public/application-requirements?route=${view.route}`).then(setReqs).catch(() => setReqs(null));
  }, [view?.route]); // eslint-disable-line react-hooks/exhaustive-deps

  const required = (name: string) => reqs?.fields.find((f) => f.name === name)?.required === true;
  const label = (name: string) => `${a.fields[name] ?? name}${required(name) ? " *" : ""}`;
  const set = (k: string) => (e: { target: { value: string } }) => setForm((s) => ({ ...s, [k]: e.target.value }));

  async function start(e: FormEvent) {
    e.preventDefault(); setError(null); setBusy("start");
    try {
      const r = await call<{ code: string }>("POST", "/api/v1/public/application-drafts", { route, locale });
      window.localStorage.setItem(STORE, r.code);
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#${r.code}`);
      setCode(r.code);
      adopt(await call<View>("GET", `/api/v1/public/application-drafts/${encodeURIComponent(r.code)}`));
      setStep(1);
    } catch (x) { fail(x as Failure); } finally { setBusy(null); }
  }

  /** Saves what is typed so far. Returns false (and shows why) if the server refused an answer. */
  async function save(): Promise<boolean> {
    if (!code) return false;
    setError(null); setFieldErrors({}); setBusy("save");
    const data: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(form)) { if (v.trim() === "") continue; data[k] = k === "yearsExperience" ? Number(v) : v.trim(); }
    try { adopt(await call<View>("PUT", `/api/v1/public/application-drafts/${encodeURIComponent(code)}`, { data })); return true; }
    catch (x) { fail(x as Failure); return false; } finally { setBusy(null); }
  }
  async function go(to: number) { if (await save()) { setStep(to); setNotice(null); window.scrollTo({ top: 0 }); } }
  async function saveLater() { if (await save()) setNotice(a.saved); }

  async function upload(kind: string, file: File | undefined) {
    if (!file || !code) return;
    setError(null); setBusy(`up-${kind}`);
    if (file.size > MAX_FILE) { setError(a.errors["too_large"]!); setBusy(null); return; }
    try {
      await call("PUT", `/api/v1/public/application-drafts/${encodeURIComponent(code)}/documents?kind=${kind}&name=${encodeURIComponent(file.name)}`, undefined, file);
      adopt(await call<View>("GET", `/api/v1/public/application-drafts/${encodeURIComponent(code)}`));
    } catch (x) { fail(x as Failure); } finally { setBusy(null); }
  }
  async function removeDoc(id: string) {
    if (!code) return;
    setBusy(`rm-${id}`);
    try { adopt(await call<View>("DELETE", `/api/v1/public/application-drafts/${encodeURIComponent(code)}/documents/${id}`)); }
    catch (x) { fail(x as Failure); } finally { setBusy(null); }
  }

  async function submit(e: FormEvent) {
    e.preventDefault(); setError(null);
    if (!consent) { setError(a.errors["consent"]!); return; }
    if (!code) return;
    setBusy("submit");
    try {
      const r = await call<{ reference: string }>("POST", `/api/v1/public/application-drafts/${encodeURIComponent(code)}/submit`, { consent: true, website });
      window.localStorage.removeItem(STORE);
      window.history.replaceState(null, "", window.location.pathname);
      setDone(r.reference ?? "");
    } catch (x) {
      const f = x as Failure;
      if (f.missing && view) setView({ ...view, missing: f.missing });
      fail(f);
    } finally { setBusy(null); }
  }

  const resumeLink = code && typeof window !== "undefined" ? `${window.location.origin}/${locale}/apply#${code}` : "";
  async function copy() { try { await navigator.clipboard.writeText(resumeLink); setCopied(true); setTimeout(() => setCopied(false), 2500); } catch { /* the link is also shown */ } }

  if (!ready) return <Skeleton className="h-64" />;
  if (done !== null) {
    return (
      <div role="status" className="rounded-lg border border-green-200 bg-green-50 p-6 text-green-900">
        <p className="flex items-center gap-2 text-lg font-semibold"><CheckCircle2 className="size-6" aria-hidden />{a.doneTitle}</p>
        <p className="mt-2 text-sm">{a.doneNote.replace("{ref}", done)}</p>
      </div>
    );
  }

  const countrySelect = (name: string) => (
    <Field label={label(name)} htmlFor={`f-${name}`} error={fieldErrors[name]}>
      <Select id={`f-${name}`} value={form[name] ?? ""} onChange={set(name)} aria-invalid={Boolean(fieldErrors[name])}>
        <option value="">{a.choose}</option>
        {countries.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
      </Select>
    </Field>
  );
  const text = (name: string, extra: { type?: string; dir?: "ltr"; max?: number; autoComplete?: string } = {}) => (
    <Field label={label(name)} htmlFor={`f-${name}`} error={fieldErrors[name]}>
      <Input id={`f-${name}`} type={extra.type ?? "text"} maxLength={extra.max ?? 80} autoComplete={extra.autoComplete} {...(extra.dir ? { dir: extra.dir } : {})}
        value={form[name] ?? ""} onChange={set(name)} aria-invalid={Boolean(fieldErrors[name])} />
    </Field>
  );

  const stepper = (
    <ol className="mb-6 flex flex-wrap gap-2 text-sm" aria-label={a.stepOf.replace("{n}", String(step + 1)).replace("{t}", String(a.steps.length))}>
      {a.steps.map((s, i) => (
        <li key={s} aria-current={i === step ? "step" : undefined}
          className={`rounded-full px-3 py-1 ${i === step ? "bg-navy-900 text-white" : i < step ? "bg-brand-50 text-navy-900" : "bg-slate-100 text-slate-700"}`}>{i + 1}. {s}</li>
      ))}
    </ol>
  );
  const alerts = (
    <>
      {notice && <div className="mb-4" role="status"><Alert tone="info">{notice}</Alert></div>}
      {error && <div className="mb-4"><Alert tone="danger">{error}</Alert></div>}
    </>
  );

  // ── step 0: choose ───────────────────────────────────────────────────────────────────────────────────────────────────────
  if (!view || step === 0) {
    return (
      <form onSubmit={start} className="space-y-5">
        {stepper}{alerts}
        <Field label={a.chooseRoute} htmlFor="route">
          <Select id="route" value={route} onChange={(e) => setRoute(e.target.value)}>
            {ROUTES.map((r) => <option key={r} value={r}>{a.routes[r]}</option>)}
          </Select>
        </Field>
        <p className="text-sm text-slate-700">{a.startNote}</p>
        <Button type="submit" loading={busy === "start"}>{busy === "start" ? a.starting : a.start}</Button>
      </form>
    );
  }

  const resumeBox = (
    <div className="mb-6 rounded-md border border-slate-200 bg-slate-50 p-4 text-sm">
      <p className="font-medium text-navy-900">{a.resumeTitle}</p>
      <p className="mt-1 text-slate-700">{a.resumeNote}</p>
      <p className="mt-2 flex flex-wrap items-center gap-2">
        <code dir="ltr" className="break-all rounded bg-white px-2 py-1 text-xs">{resumeLink}</code>
        <Button type="button" variant="secondary" onClick={copy}><Copy className="size-4" aria-hidden />{copied ? a.copied : a.copy}</Button>
      </p>
    </div>
  );
  const nav = (back: number | null, next: number | null) => (
    <div className="mt-6 flex flex-wrap gap-3">
      {back !== null && <Button type="button" variant="secondary" onClick={() => go(back)} disabled={busy !== null}>{a.back}</Button>}
      {next !== null && <Button type="button" onClick={() => go(next)} loading={busy === "save"}>{busy === "save" ? a.saving : a.next}</Button>}
      <Button type="button" variant="secondary" onClick={saveLater} disabled={busy !== null}>{a.saveLater}</Button>
    </div>
  );
  const shown = (name: string) => required(name) || ["profession", "yearsExperience", "message"].includes(name);

  return (
    <div>
      {stepper}{alerts}{step === 1 && resumeBox}
      {step === 1 && (
        <fieldset className="space-y-5"><legend className="mb-2 text-lg font-semibold text-navy-900">{a.steps[1]}</legend>
          <div className="grid gap-5 sm:grid-cols-2">
            {text("givenNames", { autoComplete: "given-name" })}{text("familyName", { autoComplete: "family-name" })}
            {text("dateOfBirth", { type: "date", dir: "ltr", autoComplete: "bday" })}
            <Field label={label("sex")} htmlFor="f-sex">
              <Select id="f-sex" value={form["sex"] ?? ""} onChange={set("sex")}>
                <option value="">{a.choose}</option><option value="male">{a.male}</option><option value="female">{a.female}</option>
              </Select>
            </Field>
            {countrySelect("nationality")}{countrySelect("residenceCountry")}
            {text("phone", { type: "tel", dir: "ltr", max: 24, autoComplete: "tel" })}{text("email", { type: "email", dir: "ltr", max: 254, autoComplete: "email" })}
          </div>
          {nav(0, 2)}
        </fieldset>
      )}
      {step === 2 && (
        <fieldset className="space-y-5"><legend className="mb-2 text-lg font-semibold text-navy-900">{a.steps[2]}</legend>
          <div className="grid gap-5 sm:grid-cols-2">
            {shown("profession") && text("profession", { max: 120 })}
            {shown("yearsExperience") && text("yearsExperience", { type: "number", dir: "ltr", max: 2 })}
            {shown("fatherGivenNames") && text("fatherGivenNames")}{shown("motherGivenNames") && text("motherGivenNames")}
            {shown("cvLanguage") && (
              <Field label={label("cvLanguage")} htmlFor="f-cvLanguage" error={fieldErrors["cvLanguage"]}>
                <Select id="f-cvLanguage" value={form["cvLanguage"] ?? ""} onChange={set("cvLanguage")}>
                  <option value="">{a.choose}</option>{Object.entries(a.cvLanguages).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </Select>
              </Field>
            )}
            {shown("destinationCountry") && countrySelect("destinationCountry")}
          </div>
          <Field label={label("message")} htmlFor="f-message" error={fieldErrors["message"]}>
            <textarea id="f-message" rows={4} maxLength={700} value={form["message"] ?? ""} onChange={set("message")}
              className="block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-navy-900" />
          </Field>
          {nav(1, 3)}
        </fieldset>
      )}
      {step === 3 && (
        <fieldset className="space-y-4"><legend className="mb-2 text-lg font-semibold text-navy-900">{a.steps[3]}</legend>
          {!reqs && <Skeleton className="h-24" />}
          {reqs?.documents.map((r) => {
            const have = view.documents.find((x) => x.kind === r.kind);
            const hint = a.docHints[r.kind] ?? a.docHints["other"]!;
            return (
              <div key={r.kind} className="rounded-md border border-slate-200 p-4">
                <p className="font-medium text-slate-900">{a.docs[r.kind] ?? r.kind} <span className="text-sm font-normal text-slate-700">({r.required ? a.required : a.optional})</span></p>
                <p id={`hint-${r.kind}`} className="mt-1 text-sm text-slate-700">{hint}</p>
                {have ? (
                  <p className="mt-2 flex flex-wrap items-center gap-3 text-sm">
                    <span className="inline-flex items-center gap-1 text-green-800"><CheckCircle2 className="size-4" aria-hidden />{a.uploaded}: <bdi>{have.name}</bdi></span>
                    <Button type="button" variant="secondary" onClick={() => removeDoc(have.id)} loading={busy === `rm-${have.id}`}><Trash2 className="size-4" aria-hidden />{a.remove}</Button>
                  </p>
                ) : null}
                <label className="mt-2 inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-navy-900 hover:bg-slate-50">
                  <FileUp className="size-4" aria-hidden />{busy === `up-${r.kind}` ? a.uploading : a.chooseFile}
                  <input type="file" className="sr-only" aria-describedby={`hint-${r.kind}`} accept={r.accepts.map((x) => ACCEPT[x]).join(",")} disabled={busy !== null}
                    onChange={(e) => { void upload(r.kind, e.target.files?.[0]); e.target.value = ""; }} />
                </label>
              </div>
            );
          })}
          {nav(2, 4)}
        </fieldset>
      )}
      {step === 4 && (
        <form onSubmit={submit} className="space-y-5">
          <h2 className="text-lg font-semibold text-navy-900">{a.reviewTitle}</h2>
          <p className="text-sm text-slate-700">{a.routes[view.route as keyof typeof a.routes]} · <span dir="ltr">{view.reference}</span></p>
          {(view.missing.fields.length + view.missing.documents.length + view.missing.invalid.length) > 0 ? (
            <div className="rounded-md bg-amber-50 p-4 text-sm text-amber-900" role="note">
              <p className="font-medium">{a.missingTitle}</p>
              <ul className="mt-1 list-disc ps-5">
                {view.missing.fields.map((f) => <li key={f}>{a.fields[f] ?? f}</li>)}
                {view.missing.documents.map((k) => <li key={k}>{a.docs[k] ?? k}</li>)}
                {view.missing.invalid.map((f) => <li key={f}>{a.missingInvalid} {a.fields[f] ?? f}</li>)}
              </ul>
            </div>
          ) : <Alert tone="success">{a.nothingMissing}</Alert>}
          <div aria-hidden className="absolute -start-[9999px] h-0 w-0 overflow-hidden">
            <label>Website<input tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} /></label>
          </div>
          <label className="flex items-start gap-3 text-sm text-slate-800">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-1 size-5 shrink-0 accent-navy-900" />
            <span>{a.consent}{" "}<Link href={`/${locale}/privacy`} target="_blank" className="font-medium text-navy-900 underline underline-offset-2">{a.consentLink}</Link> *</span>
          </label>
          <div className="flex flex-wrap gap-3">
            <Button type="button" variant="secondary" onClick={() => setStep(3)} disabled={busy !== null}>{a.back}</Button>
            <Button type="submit" loading={busy === "submit"}>{busy === "submit" ? a.sending : a.submit}</Button>
          </div>
        </form>
      )}
    </div>
  );
}
