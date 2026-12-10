"use client";
import { useState } from "react";
import { Button } from "@globe-bridge/ui";
import { useI18n } from "@/lib/i18n-context";

/** A destructive action asks once more inline (no browser dialog), then runs. */
export function ConfirmButton({ label, confirm, onConfirm, busy, variant = "ghost" }: { label: string; confirm: string; onConfirm: () => void; busy?: boolean; variant?: "ghost" | "secondary" | "primary" }) {
  const { t } = useI18n();
  const [asking, setAsking] = useState(false);
  if (!asking) return <Button type="button" variant={variant} onClick={() => setAsking(true)}>{label}</Button>;
  return (
    <span className="inline-flex flex-wrap items-center gap-2" role="group" aria-label={confirm}>
      <span className="text-sm text-slate-700">{confirm}</span>
      <Button type="button" variant={variant === "ghost" ? "danger" : "primary"} loading={busy} onClick={onConfirm}>{label}</Button>
      <Button type="button" variant="ghost" onClick={() => setAsking(false)}>{t.common.cancel}</Button>
    </span>
  );
}

