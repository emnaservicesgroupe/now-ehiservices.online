"use client";
import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Alert, BrandMark, Button, Card, Field, Input } from "@globe-bridge/ui";
import { ShieldCheck } from "lucide-react";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { ApiError } from "@/lib/api";
import { errorMessage } from "@/lib/errors";

export default function LoginPage() {
  const { t, setLocale, locale } = useI18n();
  const { state, login } = useAuth();
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { if (state.status === "authed") router.replace("/"); }, [state, router]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const me = await login(email.trim(), password, needCode ? totp.trim() : undefined);
      router.replace(me.mfa.required && !me.mfa.passed ? "/security/mfa" : "/");
    } catch (err) {
      if (err instanceof ApiError && err.code === "auth.mfa_required") { setNeedCode(true); setError(null); }
      else setError(errorMessage(t, err));
      if (err instanceof ApiError && err.code === "auth.invalid_code") setTotp("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main id="main" className="grid min-h-dvh lg:grid-cols-2">
      <section className="relative hidden overflow-hidden bg-navy-900 p-12 text-white lg:flex lg:flex-col lg:justify-between">
        <BrandMark className="text-lg text-white" label={t.appName} />
        <div>
          <ShieldCheck className="mb-4 size-10 text-gold-500" aria-hidden />
          <p className="max-w-md text-3xl font-semibold leading-snug">{t.login.subtitle}</p>
          <p className="mt-3 max-w-md text-sm text-navy-100">{t.login.restricted}</p>
        </div>
        <div aria-hidden className="pointer-events-none absolute -bottom-24 -end-24 size-96 rounded-full border border-gold-500/30" />
      </section>

      <section className="flex items-center justify-center p-6">
        <Card className="w-full max-w-md p-6 sm:p-8">
          <div className="mb-6 flex items-center justify-between">
            <BrandMark className="text-navy-900 lg:hidden" label={t.appName} />
            <button type="button" onClick={() => setLocale(locale === "ar" ? "en" : "ar")} className="ms-auto min-h-11 rounded px-3 text-sm font-medium text-navy-900 hover:bg-brand-50">
              {t.common.language}
            </button>
          </div>
          <h1 className="text-2xl font-semibold text-navy-900">{t.login.title}</h1>
          <p className="mt-1 text-sm text-slate-600 lg:hidden">{t.login.subtitle}</p>

          <form onSubmit={submit} className="mt-6 space-y-4" noValidate>
            {error && <Alert tone="danger">{error}</Alert>}
            {needCode && !error && <Alert tone="info">{t.errors["auth.mfa_required"]}</Alert>}
            <Field label={t.login.email} htmlFor="email">
              <Input id="email" type="email" autoComplete="username" inputMode="email" required value={email} onChange={(e) => setEmail(e.target.value)} dir="ltr" />
            </Field>
            <Field label={t.login.password} htmlFor="password">
              <Input id="password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} dir="ltr" />
            </Field>
            {needCode && (
              <Field label={t.login.code} hint={t.login.codeHint} htmlFor="totp">
                <Input id="totp" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required autoFocus value={totp} onChange={(e) => setTotp(e.target.value.replace(/\D/g, ""))} dir="ltr" className="tracking-[0.4em]" />
              </Field>
            )}
            <Button type="submit" className="w-full" loading={busy}>{t.login.submit}</Button>
          </form>
        </Card>
      </section>
    </main>
  );
}
