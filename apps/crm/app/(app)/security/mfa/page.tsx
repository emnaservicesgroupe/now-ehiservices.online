"use client";
import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import QRCode from "qrcode";
import { Alert, Button, Card, Field, Input } from "@globe-bridge/ui";
import { ShieldCheck } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";

type Enrollment = { secret: string; otpauthUri: string };

export default function MfaSetup() {
  const { t } = useI18n();
  const { state, reloadMe } = useAuth();
  const router = useRouter();
  const [setup, setSetup] = useState<Enrollment | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [setupCode, setSetupCode] = useState("");
  // Staff need the owner's one-time setup code; only the owner's own first setup goes without (bootstrap).
  const needsSetupCode = state.status === "authed" && !state.me.isOwner;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (setup) void QRCode.toDataURL(setup.otpauthUri, { margin: 1, width: 224, color: { dark: "#0a2342", light: "#ffffff" } }).then(setQr);
  }, [setup]);

  const enrolled = state.status === "authed" && state.me.mfa.enrolled && !setup;

  async function start() {
    setBusy(true); setError(null);
    try {
      setSetup(await api<Enrollment>("/api/v1/auth/mfa/enroll", { method: "POST", body: needsSetupCode ? { enrollmentCode: setupCode } : {} }));
    } catch (e) { setError(errorMessage(t, e)); } finally { setBusy(false); }
  }
  async function confirm(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await api("/api/v1/auth/mfa/confirm", { method: "POST", body: { code } });
      await reloadMe();
      setDone(true);
      setTimeout(() => router.replace("/"), 1200);
    } catch (err) { setError(errorMessage(t, err)); setCode(""); } finally { setBusy(false); }
  }

  return (
    <div className="mx-auto max-w-lg space-y-4">
      <h1 className="flex items-center gap-2 text-2xl font-semibold text-navy-900"><ShieldCheck className="size-7 text-gold-700" aria-hidden />{t.mfa.title}</h1>
      <Card className="space-y-4 p-4 sm:p-6">
        {done || enrolled ? <Alert tone="success">{t.mfa.done}</Alert> : (
          <>
            <p className="text-sm text-slate-700">{t.mfa.intro}</p>
            {error && <Alert tone="danger">{error}</Alert>}
            {!setup ? (
              <div className="space-y-4">
                {needsSetupCode && (
                  <Field label={t.mfa.setupCode} htmlFor="setup-code" hint={t.mfa.setupCodeHint}>
                    <Input id="setup-code" autoComplete="off" maxLength={40} required value={setupCode} onChange={(e) => setSetupCode(e.target.value)} dir="ltr" className="font-mono uppercase tracking-wider" />
                  </Field>
                )}
                <Button onClick={start} loading={busy} disabled={needsSetupCode && setupCode.trim().length < 16}>{t.mfa.start}</Button>
              </div>
            ) : (
              <form onSubmit={confirm} className="space-y-4" noValidate>
                <div className="flex justify-center">
                  {qr && <img src={qr} alt="QR" width={224} height={224} className="rounded-md border border-slate-200" />}
                </div>
                <details className="text-sm">
                  <summary className="min-h-11 cursor-pointer py-2 font-medium text-navy-900">{t.mfa.secret}</summary>
                  <p className="ltr-iso break-all rounded bg-slate-100 p-3 font-mono text-sm tracking-wider">{setup.secret}</p>
                </details>
                <Field label={t.mfa.code} htmlFor="code">
                  <Input id="code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} pattern="[0-9]{6}" required value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} dir="ltr" className="tracking-[0.4em]" />
                </Field>
                <Button type="submit" loading={busy} className="w-full">{t.mfa.confirm}</Button>
              </form>
            )}
          </>
        )}
      </Card>
    </div>
  );
}
