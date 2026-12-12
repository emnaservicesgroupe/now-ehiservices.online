"use client";
import { useEffect, useState } from "react";
import { Alert, Skeleton } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { ProfileCard } from "@/components/company/profile-card";
import { TemplateCard } from "@/components/company/template-card";

// The owner's company details and the I-Form template. Nothing here is filled in for the owner.
export default function CompanyPage() {
  const { t } = useI18n();
  const { state } = useAuth();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const [entityId, setEntityId] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { api<{ items: { id: string }[] }>("/api/v1/reference/entities").then((r) => setEntityId(r.items[0]?.id ?? "")).catch((e) => setError(errorMessage(t, e))); }, [t]);

  return (
    <div className="space-y-4">
      <div><h1 className="text-2xl font-semibold text-navy-900">{t.cmp.title}</h1><p className="mt-1 max-w-3xl text-sm text-slate-600">{t.cmp.subtitle}</p></div>
      {error && <Alert tone="danger">{error}</Alert>}
      {state.status === "authed" && !isOwner ? <Alert tone="info">{t.cmp.notOwner}</Alert>
        : !entityId ? <div className="space-y-3" role="status" aria-label={t.common.loading}><Skeleton className="h-10" /><Skeleton className="h-10" /></div>
        : (<><ProfileCard entityId={entityId} /><TemplateCard entityId={entityId} /></>)}
    </div>
  );
}
