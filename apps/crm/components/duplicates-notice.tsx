"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { Card, StatusChip } from "@globe-bridge/ui";
import { AlertTriangle } from "lucide-react";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";

export type DuplicateSignal = "passport" | "phone" | "whatsapp" | "email" | "name_dob";
type Result = {
  matches: { candidateId: string; fileNo: string; name: string; signals: DuplicateSignal[] }[];
  possibleElsewhere: boolean;
};

/**
 * Possible duplicates of this candidate (BR-02). Matches the user can already see are listed with what matched; a
 * match on a candidate they cannot see is only ever the fixed "contact administration" message.
 * Renders nothing when there is nothing to say. refreshKey: change it after any edit that can create a match.
 */
export function DuplicatesNotice({ candidateId, refreshKey }: { candidateId: string; refreshKey: string }) {
  const { t } = useI18n();
  const [r, setR] = useState<Result | null>(null);
  useEffect(() => {
    let live = true;
    api<Result>(`/api/v1/candidates/${candidateId}/duplicates`).then((x) => { if (live) setR(x); }).catch(() => { if (live) setR(null); });
    return () => { live = false; };
  }, [candidateId, refreshKey]);

  if (!r || (!r.matches.length && !r.possibleElsewhere)) return null;
  return (
    <Card className="p-4 sm:p-6">
      <section aria-labelledby="dup-title" data-testid="duplicates" className="space-y-3">
        <h2 id="dup-title" className="flex items-center gap-2 text-base font-semibold text-amber-900">
          <AlertTriangle className="size-5" aria-hidden /> {t.dup.title}
        </h2>
        {r.matches.length > 0 && (
          <ul className="divide-y divide-slate-100">
            {r.matches.map((m) => (
              <li key={m.candidateId} className="flex flex-wrap items-center gap-2 py-2">
                <Link href={`/candidates/${m.candidateId}`} className="font-medium text-navy-800 underline-offset-2 hover:underline">{m.name}</Link>
                <span className="font-mono text-xs text-slate-500">{m.fileNo}</span>
                {m.signals.map((s) => <StatusChip key={s} tone="warning">{t.dup.signals[s]}</StatusChip>)}
              </li>
            ))}
          </ul>
        )}
        {r.possibleElsewhere && <p className="text-sm text-amber-900">{t.errors["duplicate.possible"]}</p>}
        <p className="text-xs text-slate-600">{t.dup.note}</p>
      </section>
    </Card>
  );
}
