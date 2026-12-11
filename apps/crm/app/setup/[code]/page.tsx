"use client";
import { use, useState, type FormEvent } from "react";
import Link from "next/link";
import { Alert, BrandMark, Button, Card, Field, Input } from "@globe-bridge/ui";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { ApiError } from "@/lib/api";

/** The one-time link the owner sends: the new staff or agency member chooses their own password here, then signs in. */
export default function SetupAccountPage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = use(params);
  const { t, locale, setLocale } = useI18n();
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault(); setError(null);
    if (pw.length < 12) { setError(t.tm.pwShort); return; }
    if (pw !== pw2) { setError(t.tm.pwMismatch); return; }
    setBusy(true);
    try {
      const res = await fetch("/api/v1/auth/setup-account", {
        method: "POST", credentials: "omit", cache: "no-store",
        headers: { "x-gb-csrf": "1", "content-type": "application/json" }, body: JSON.stringify({ code, password: pw }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { code?: string } } | null;
        throw new ApiError(res.status, body?.error?.code ?? "generic", "setup");
      }
      setDone(true); setPw(""); setPw2("");
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }

  return (
    <main id="main" className="grid min-h-dvh place-items-center p-6">
      <Card className="w-full max-w-md p-6 sm:p-8">
        <div className="mb-6 flex items-center justify-between">
          <BrandMark className="text-navy-900" label={t.appName} />
          <button type="button" onClick={() => setLocale(locale === "ar" ? "en" : "ar")} className="min-h-11 rounded px-3 text-sm font-medium text-navy-900 hover:bg-brand-50">{t.common.language}</button>
        </div>
        <h1 className="text-2xl font-semibold text-navy-900">{t.tm.setupTitle}</h1>
        {done ? (
          <div className="mt-4 space-y-4" data-testid="setup-done">
            <Alert tone="success">{t.tm.setupDone}</Alert>
            <Link href="/login" className="inline-flex min-h-11 items-center rounded-md bg-navy-900 px-4 text-sm font-semibold text-white">{t.login.submit}</Link>
          </div>
        ) : (
          <form onSubmit={submit} className="mt-4 space-y-4" noValidate data-testid="setup-form">
            <p className="text-sm text-slate-700">{t.tm.setupIntro}</p>
            {error && <Alert tone="danger">{error}</Alert>}
            <Field label={t.tm.newPassword} hint={t.tm.pwHint} htmlFor="pw">
              <Input id="pw" type="password" autoComplete="new-password" required minLength={12} value={pw} onChange={(e) => setPw(e.target.value)} dir="ltr" />
            </Field>
            <Field label={t.tm.repeatPassword} htmlFor="pw2">
              <Input id="pw2" type="password" autoComplete="new-password" required value={pw2} onChange={(e) => setPw2(e.target.value)} dir="ltr" />
            </Field>
            <Button type="submit" className="w-full" loading={busy}>{t.tm.setupSubmit}</Button>
          </form>
        )}
      </Card>
    </main>
  );
}
