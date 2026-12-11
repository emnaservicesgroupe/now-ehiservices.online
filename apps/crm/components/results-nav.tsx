"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";
import { useI18n } from "@/lib/i18n-context";
import { readList, type ListReturn } from "@/lib/list-return";

/**
 * "Back to results" plus previous/next within the list the file was opened from (blueprint §19, T27).
 * Leaving with unsaved changes asks first. A file the person can no longer open shows the usual neutral "not found".
 */
export function ResultsNav({ candidateId, dirty }: { candidateId: string; dirty: boolean }) {
  const { t, f } = useI18n();
  const router = useRouter();
  const [list, setList] = useState<ListReturn | null>(null);
  useEffect(() => { setList(readList()); }, []);

  const go = (href: string) => (e: React.MouseEvent) => {
    if (dirty && !window.confirm(t.nav2.unsaved)) { e.preventDefault(); return; }
    e.preventDefault();
    router.push(href);
  };
  const link = "inline-flex min-h-11 items-center gap-1 text-sm font-medium text-navy-900 hover:underline";
  const i = list ? list.ids.indexOf(candidateId) : -1;
  const prev = i > 0 ? list!.ids[i - 1] : null;
  const next = i >= 0 && list && i < list.ids.length - 1 ? list.ids[i + 1] : null;

  return (
    <nav aria-label={t.nav2.label} className="flex flex-wrap items-center justify-between gap-2" data-testid="results-nav">
      <Link href={list?.url ?? "/candidates"} onClick={go(list?.url ?? "/candidates")} className={link}>
        <ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden />{list ? t.nav2.back : t.common.back}
      </Link>
      {i >= 0 && list && (
        <div className="flex items-center gap-1">
          {prev ? <Link href={`/candidates/${prev}`} onClick={go(`/candidates/${prev}`)} className={`${link} px-2`}><ChevronLeft className="size-4 rtl:-scale-x-100" aria-hidden />{t.nav2.prev}</Link>
            : <span className="px-2 text-sm text-slate-400" aria-disabled="true">{t.nav2.prev}</span>}
          <span className="text-sm text-slate-600" data-testid="results-position">{f(t.nav2.position, { n: i + 1, total: list.ids.length })}</span>
          {next ? <Link href={`/candidates/${next}`} onClick={go(`/candidates/${next}`)} className={`${link} px-2`}>{t.nav2.next}<ChevronRight className="size-4 rtl:-scale-x-100" aria-hidden /></Link>
            : <span className="px-2 text-sm text-slate-400" aria-disabled="true">{t.nav2.next}</span>}
        </div>
      )}
    </nav>
  );
}
