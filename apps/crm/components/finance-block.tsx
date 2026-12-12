"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { Card, Skeleton } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";

type Money = { currency: string; amount: string; count: number };
type Summary = { visible: boolean; collected: Record<string, Money[]>; paidOut: Record<string, Money[]>; owedToUs: Money[]; owedByUs: Money[]; overdueToUs: Money[]; overdueByUs: Money[] };

/**
 * The dashboard's money block. Each card shows one line per currency (never a mixed total) and opens the very list it counts:
 * the link carries the same filters the server used. Hidden entirely for anyone who may not see accounting.
 */
export function FinanceBlock() {
  const { t } = useI18n();
  const [s, setS] = useState<Summary | null | undefined>(undefined);
  useEffect(() => { api<Summary>("/api/v1/finance/summary").then(setS).catch(() => setS(null)); }, []);
  if (s === null || (s && !s.visible)) return null;
  const f = t.dashx.fin;
  const cards: { id: string; label: string; money: Money[] | undefined; href: string }[] = [
    { id: "collectedToday", label: f.collectedToday, money: s?.collected["today"], href: "/finance?tab=payments&side=receivable&direction=received&period=today" },
    { id: "collectedWeek", label: f.collectedWeek, money: s?.collected["week"], href: "/finance?tab=payments&side=receivable&direction=received&period=week" },
    { id: "collectedMonth", label: f.collectedMonth, money: s?.collected["month"], href: "/finance?tab=payments&side=receivable&direction=received&period=month" },
    { id: "collectedYear", label: f.collectedYear, money: s?.collected["year"], href: "/finance?tab=payments&side=receivable&direction=received&period=year" },
    { id: "paidToday", label: f.paidToday, money: s?.paidOut["today"], href: "/finance?tab=payments&side=payable&direction=paid&period=today" },
    { id: "paidWeek", label: f.paidWeek, money: s?.paidOut["week"], href: "/finance?tab=payments&side=payable&direction=paid&period=week" },
    { id: "paidMonth", label: f.paidMonth, money: s?.paidOut["month"], href: "/finance?tab=payments&side=payable&direction=paid&period=month" },
    { id: "paidYear", label: f.paidYear, money: s?.paidOut["year"], href: "/finance?tab=payments&side=payable&direction=paid&period=year" },
    { id: "owedToUs", label: f.owedToUs, money: s?.owedToUs, href: "/finance?tab=documents&side=receivable&status=unpaid" },
    { id: "owedByUs", label: f.owedByUs, money: s?.owedByUs, href: "/finance?tab=documents&side=payable&status=unpaid" },
    { id: "overdueToUs", label: f.overdueToUs, money: s?.overdueToUs, href: "/finance?tab=documents&side=receivable&status=overdue" },
    { id: "overdueByUs", label: f.overdueByUs, money: s?.overdueByUs, href: "/finance?tab=documents&side=payable&status=overdue" },
  ];
  return (
    <section aria-label={f.title} className="space-y-3" data-testid="finance-block">
      <div><h2 className="text-base font-semibold text-navy-900">{f.title}</h2><p className="text-xs text-slate-600">{f.hint}</p></div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {cards.map((c) => (
          <Link key={c.id} href={c.href} className="block" data-testid={`fin-${c.id}`} aria-label={`${c.label}. ${f.open}`}>
            <Card className="h-full p-4 transition hover:border-gold-500">
              <p className="text-sm text-slate-600">{c.label}</p>
              {c.money === undefined ? <Skeleton className="mt-2 h-6 w-24" /> : c.money.length === 0 ? <p className="mt-1 text-lg font-semibold text-slate-500">{f.none}</p> : (
                <ul className="mt-1 space-y-0.5">{c.money.map((m) => <li key={m.currency} className="text-xl font-semibold tabular-nums text-navy-900" dir="ltr" data-currency={m.currency}>{m.amount} <span className="text-sm font-medium text-slate-600">{m.currency}</span></li>)}</ul>
              )}
            </Card>
          </Link>
        ))}
      </div>
    </section>
  );
}
