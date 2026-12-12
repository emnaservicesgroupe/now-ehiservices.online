"use client";
import { useEffect, useState } from "react";
import { Alert, Skeleton } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { StatementTab } from "@/components/payroll/statement-tab";
import { RulesTab } from "@/components/payroll/rules-tab";
import { CommissionsTab } from "@/components/payroll/commissions-tab";
import { AdvancesTab } from "@/components/payroll/advances-tab";
import { ReportTab } from "@/components/payroll/report-tab";

type Tab = "statement" | "commissions" | "rules" | "advances" | "report";

// Phase G. The owner and whoever holds salary:view see every tab (the owner alone changes anything); everyone else on staff sees only
// their own commissions and advances.
export default function PayrollPage() {
  const { t } = useI18n();
  const { state, can } = useAuth();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const privileged = isOwner || can("salary:view");
  const [entityId, setEntityId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>(privileged ? "statement" : "commissions");

  useEffect(() => { api<{ items: { id: string }[] }>("/api/v1/reference/entities").then((r) => setEntityId(r.items[0]?.id ?? "")).catch((e) => setError(errorMessage(t, e))); }, [t]);
  const tabs: Tab[] = privileged ? ["statement", "commissions", "rules", "advances", "report"] : ["commissions", "advances"];

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold text-navy-900">{privileged ? t.pay.title : t.pay.mineTitle}</h1>
        <p className="mt-1 max-w-3xl text-sm text-slate-600">{privileged ? t.pay.subtitle : t.pay.mineSubtitle}</p>
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      <div role="tablist" aria-label={t.pay.title} className="flex flex-wrap gap-2 border-b border-slate-200">
        {tabs.map((k) => (
          <button key={k} type="button" role="tab" id={`pr-tab-${k}`} aria-selected={tab === k} aria-controls={`pr-panel-${k}`}
            onClick={() => setTab(k)}
            className={`-mb-px rounded-t-md border-b-2 px-4 py-2 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-navy-700 ${tab === k ? "border-navy-900 text-navy-900" : "border-transparent text-slate-700 hover:text-navy-900"}`}>
            {t.pay.tabs[k]}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`pr-panel-${tab}`} aria-labelledby={`pr-tab-${tab}`}>
        {!entityId ? <div className="space-y-3" role="status" aria-label={t.common.loading}><Skeleton className="h-10" /><Skeleton className="h-10" /></div>
          : tab === "statement" ? <StatementTab entityId={entityId} isOwner={isOwner} />
          : tab === "commissions" ? <CommissionsTab entityId={entityId} isOwner={isOwner} />
          : tab === "rules" ? <RulesTab entityId={entityId} isOwner={isOwner} />
          : tab === "advances" ? <AdvancesTab entityId={entityId} isOwner={isOwner} />
          : <ReportTab entityId={entityId} />}
      </div>
    </div>
  );
}
