"use client";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { Button, Skeleton } from "@globe-bridge/ui";
import { ArrowLeft, Printer } from "lucide-react";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";

// Printable documents (item 7): no menu, a toolbar that is not printed, then the sheet. "Print" also saves a PDF.
export default function PrintLayout({ children }: { children: React.ReactNode }) {
  const { state } = useAuth();
  const { t } = useI18n();
  const router = useRouter();
  useEffect(() => {
    if (state.status === "anon") router.replace("/login");
    if (state.status === "authed" && state.me.mfa.required && !state.me.mfa.passed) router.replace("/security/mfa");
  }, [state, router]);
  if (state.status !== "authed" || (state.me.mfa.required && !state.me.mfa.passed)) {
    return <div className="grid min-h-dvh place-items-center" role="status" aria-label={t.common.loading}><Skeleton className="h-6 w-64" /></div>;
  }
  return (
    <div className="min-h-dvh bg-slate-100 py-6 print:bg-white print:py-0">
      <div className="mx-auto mb-4 flex max-w-[210mm] items-center justify-between gap-3 px-2 print:hidden">
        <Button variant="secondary" onClick={() => router.back()}><ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden />{t.common.back}</Button>
        <p className="text-xs text-slate-600">{t.pt.pdfHint}</p>
        <Button onClick={() => window.print()}><Printer className="size-4" aria-hidden />{t.pt.print}</Button>
      </div>
      <main id="main">{children}</main>
    </div>
  );
}
