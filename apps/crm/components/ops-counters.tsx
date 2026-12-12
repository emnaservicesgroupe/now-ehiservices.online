"use client";
import { useCallback, useEffect, useState } from "react";
import { Button, StatCard } from "@globe-bridge/ui";
import { RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { COUNTERS } from "@/lib/counters";

export function OpsCounters() {
  const { t, date, f } = useI18n();
  const { can } = useAuth();
  const [values, setValues] = useState<Record<string, number | null> | null>(null);
  const [at, setAt] = useState<string | null>(null);
  const shown = COUNTERS.filter((c) => can(c.perm));

  const load = useCallback(async () => {
    setValues(null);
    const entityId = shown.some((c) => c.key === "missingDocuments")
      ? ((await api<{ items: { id: string }[] }>("/api/v1/reference/entities").catch(() => ({ items: [] as { id: string }[] }))).items[0]?.id ?? "")
      : "";
    const entries = await Promise.all(shown.map(async (c) => {
      const url = c.endpoint(entityId);
      if (!url) return [c.key, null] as const;
      try { return [c.key, c.count(await api(url))] as const; } catch { return [c.key, null] as const; }
    }));
    setValues(Object.fromEntries(entries));
    setAt(new Date().toISOString());
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown.length]);
  useEffect(() => { if (shown.length) void load(); }, [load, shown.length]);
  if (!shown.length) return null;

  return (
    <section aria-label={t.dashx.ops["title"]} className="space-y-3" data-testid="ops-counters">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-navy-900">{t.dashx.ops["title"]}</h2>
        <div className="flex items-center gap-3 text-xs text-slate-600">
          {at && <span data-testid="ops-updated">{f(t.dashx.ops["updated"]!, { time: date(at) })}</span>}
          <Button variant="secondary" onClick={() => void load()} aria-label={t.dashx.ops["refresh"]!}><RefreshCw className="size-4" aria-hidden /></Button>
        </div>
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {shown.map((c) => (
          <div key={c.key} data-testid="ops-counter" data-key={c.key}>
            <StatCard label={t.dashx.counters[c.key]!.label} value={values?.[c.key] ?? "—"} loading={values === null} hint={t.dashx.counters[c.key]!.def} href={c.href} />
          </div>
        ))}
      </div>
    </section>
  );
}
