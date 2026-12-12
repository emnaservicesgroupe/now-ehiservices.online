"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { BrandMark, Button, cn, Skeleton } from "@globe-bridge/ui";
import { Building2, Inbox, LayoutDashboard, LogOut, Menu, ShieldCheck, Users, X, Briefcase, CopyCheck, CalendarDays, Handshake, Network, Tags, BookOpen, Receipt, BadgeEuro, UserPlus, Wallet, HandCoins, BarChart3, FileWarning, Share2, KeyRound, BellRing, MessageSquare, BadgePercent, Landmark } from "lucide-react";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { api } from "@/lib/api";
import { useLogo } from "@/components/logo";
import { GlobalSearch } from "@/components/global-search";
import { AssistantPanel } from "@/components/assistant-panel";
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";

const NAV_KEY = "gb_nav_collapsed";

export default function AppLayout({ children }: { children: React.ReactNode }) {
  const { state, logout, can } = useAuth();
  const { t, locale, setLocale } = useI18n();
  const router = useRouter();
  const path = usePathname();
  const [open, setOpen] = useState(false);
  // Desktop menu: full width, or icons only. The choice is remembered on this device (read after load, so the server render is stable).
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => { try { setCollapsed(localStorage.getItem(NAV_KEY) === "1"); } catch { /* storage blocked: stay expanded */ } }, []);
  const toggleNav = () => setCollapsed((c) => { const n = !c; try { localStorage.setItem(NAV_KEY, n ? "1" : "0"); } catch { /* ignore */ } return n; });

  useEffect(() => { setOpen(false); }, [path]);
  // The company logo (owner sets it on the dashboard) sits above the CRM name once there is one.
  const authed = state.status === "authed";
  const [entityId, setEntityId] = useState<string | null>(null);
  useEffect(() => {
    if (!authed) return;
    api<{ items: { id: string }[] }>("/api/v1/reference/entities").then((r) => setEntityId(r.items[0]?.id ?? null)).catch(() => setEntityId(null));
  }, [authed]);
  const companyLogo = useLogo("entity", entityId);
  // Agency accounts see a banner: they only reach their own agency's candidates.
  const [agency, setAgency] = useState<{ id: string; name: string } | null>(null);
  const [chatUnread, setChatUnread] = useState(0);
  useEffect(() => {
    if (!authed) return;
    api<{ agency: { id: string; name: string } | null }>("/api/v1/me/agency").then((r) => setAgency(r.agency)).catch(() => setAgency(null));
  }, [authed]);
  // Unread chat messages for the menu badge: a light poll plus an instant refresh when the chat page marks something read or sends.
  const canChat = authed && can("chat:use");
  useEffect(() => {
    if (!canChat) return;
    let live = true;
    const load = () => api<{ unread: number }>("/api/v1/chat/unread").then((r) => { if (live) setChatUnread(r.unread); }).catch(() => undefined);
    void load();
    const timer = window.setInterval(load, 15_000);
    window.addEventListener("gb-chat-changed", load);
    return () => { live = false; window.clearInterval(timer); window.removeEventListener("gb-chat-changed", load); };
  }, [canChat]);
  useEffect(() => {
    if (state.status === "anon") router.replace("/login");
    // Server enforces this too (403 auth.mfa_enrollment_required); redirecting is just the friendly path.
    if (state.status === "authed" && state.me.mfa.required && !state.me.mfa.passed && path !== "/security/mfa") router.replace("/security/mfa");
  }, [state, path, router]);

  if (state.status !== "authed") {
    return (
      <div className="grid min-h-dvh place-items-center" role="status" aria-label={t.common.loading}>
        <div className="w-64 space-y-3"><Skeleton className="h-6" /><Skeleton className="h-4 w-40" /></div>
      </div>
    );
  }
  const me = state.me;
  const gated = me.mfa.required && !me.mfa.passed;

  const items = gated ? [] : [
    { href: "/", label: t.nav.dashboard, icon: LayoutDashboard, group: t.nav.groupOverview, show: true },
    { href: "/calendar", label: t.nav.calendar, icon: CalendarDays, group: t.nav.groupOverview, show: true },
    { href: "/alerts", label: t.nav.alerts, icon: BellRing, group: t.nav.groupOverview, show: true },
    { href: "/chat", label: t.nav.chat, icon: MessageSquare, group: t.nav.groupOverview, show: can("chat:use") },
    { href: "/candidates", label: t.nav.candidates, icon: Users, group: t.nav.groupRecruitment, show: can("candidate:view") },
    { href: "/missing-documents", label: t.nav.missingDocs, icon: FileWarning, group: t.nav.groupRecruitment, show: can("candidate:view") },
    { href: "/shares", label: t.nav.shares, icon: Share2, group: t.nav.groupRecruitment, show: can("candidate:share") },
    { href: "/inquiries", label: t.nav.inquiries, icon: Inbox, group: t.nav.groupRecruitment, show: can("inquiry:view") },
    { href: "/duplicates", label: t.nav.duplicates, icon: CopyCheck, group: t.nav.groupRecruitment, show: can("duplicate:review") },
    { href: "/employers", label: t.nav.employers, icon: Building2, group: t.nav.groupPartners, show: can("employer:view") },
    { href: "/jobs", label: t.nav.jobs, icon: Briefcase, group: t.nav.groupPartners, show: can("job:view") },
    { href: "/requests", label: t.nav.requests, icon: Handshake, group: t.nav.groupPartners, show: can("employer_request:view") },
    { href: "/agencies", label: t.nav.agencies, icon: Network, group: t.nav.groupPartners, show: can("agency:view") },
    { href: "/recruiters", label: t.nav.recruiters, icon: UserPlus, group: t.nav.groupPartners, show: me.isOwner || can("recruiter:view") },
    { href: "/services", label: t.nav.services, icon: BadgeEuro, group: t.nav.groupFinance, show: me.isOwner || can("candidate:view") },
    { href: "/prices", label: t.nav.prices, icon: Tags, group: t.nav.groupFinance, show: me.isOwner || can("price:view_sale") || can("price:view_cost") },
    { href: "/finance", label: t.nav.finance, icon: Receipt, group: t.nav.groupFinance, show: me.isOwner || can("ledger:view") },
    { href: "/ledger", label: t.nav.ledger, icon: BookOpen, group: t.nav.groupFinance, show: me.isOwner || can("ledger:view") },
    { href: "/spending", label: t.nav.spending, icon: Wallet, group: t.nav.groupFinance, show: me.isOwner || can("ledger:create") || can("ledger:view") },
    { href: "/salaries", label: t.nav.salaries, icon: HandCoins, group: t.nav.groupFinance, show: me.isOwner || can("salary:view") },
    // Everyone on staff reads their own commissions and advances here; the owner and salary:view also get payroll, rules and reports.
    { href: "/payroll", label: t.nav.payroll, icon: BadgePercent, group: t.nav.groupFinance, show: agency === null },
    { href: "/reports", label: t.nav.reports, icon: BarChart3, group: t.nav.groupFinance, show: me.isOwner || can("report:view") },
    { href: "/team", label: t.nav.team, icon: KeyRound, group: t.nav.groupAdmin, show: me.isOwner },
    { href: "/company", label: t.nav.company, icon: Landmark, group: t.nav.groupAdmin, show: me.isOwner },
  ].filter((i) => i.show);
  const groups = [...new Set(items.map((i) => i.group))];

  // `compact` = the desktop menu folded to icons: every name stays available to screen readers and as a tooltip.
  const renderNav = (compact: boolean) => (
    <nav aria-label="Primary" className={cn("gb-scroll flex-1 space-y-5 overflow-y-auto py-4", compact ? "px-2" : "px-3")}>
      {groups.map((g) => (
        <div key={g}>
          {compact && <hr aria-hidden className="mx-2 mb-2 border-white/10" />}
          <p className={cn("px-3 pb-1 text-xs font-semibold uppercase tracking-wide text-navy-100/70", compact && "sr-only")}>{g}</p>
          <ul className="space-y-1">
            {items.filter((i) => i.group === g).map(({ href, label, icon: Icon }) => {
              const active = href === "/" ? path === "/" : path.startsWith(href);
              return (
                <li key={href}>
                  <Link href={href} aria-current={active ? "page" : undefined} title={compact ? label : undefined}
                    className={cn("relative flex min-h-11 items-center gap-3 rounded-md text-sm font-medium transition-colors", compact ? "justify-center px-0" : "px-3", active ? "bg-white/15 text-white" : "text-navy-100 hover:bg-white/10 hover:text-white")}>
                    <Icon className="size-5 shrink-0" aria-hidden /><span className={cn(compact && "sr-only")}>{label}</span>
                    {href === "/chat" && chatUnread > 0 && <span className={cn("rounded-full bg-gold-500 px-2 py-0.5 text-xs font-semibold text-navy-950", compact ? "absolute end-0.5 top-0.5 px-1.5" : "ms-auto")} data-testid="chat-unread" aria-label={fmt(t.chat.unreadLabel, { n: String(chatUnread) })}>{chatUnread}</span>}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      {!me.mfa.enrolled && (
        <div>
          <Link href="/security/mfa" title={compact ? t.nav.security : undefined} className={cn("flex min-h-11 items-center gap-3 rounded-md text-sm font-medium text-gold-100 hover:bg-white/10", compact ? "justify-center px-0" : "px-3")}>
            <ShieldCheck className="size-5 shrink-0 text-gold-500" aria-hidden /><span className={cn(compact && "sr-only")}>{t.nav.security}</span>
          </Link>
        </div>
      )}
    </nav>
  );

  return (
    <div className={cn("min-h-dvh lg:grid print:!block", collapsed ? "lg:grid-cols-[4.5rem_1fr]" : "lg:grid-cols-[16rem_1fr]")}>
      {/* Desktop sidebar */}
      <aside className="sticky top-0 hidden h-dvh flex-col bg-navy-900 lg:flex print:!hidden">
        <div className={cn("flex h-16 items-center", collapsed ? "justify-center px-2" : "px-5")}>
          {collapsed
            ? <BrandMark variant="mark" size="sm" label={t.appName} />
            : companyLogo ? <span className="flex items-center gap-3"><span className="grid h-10 max-w-[6.5rem] place-items-center rounded bg-white px-2"><img src={companyLogo} alt={t.lo.company} className="max-h-8 max-w-full object-contain" data-testid="company-logo" /></span><span className="text-sm font-semibold text-white">{t.appName}</span></span> : <BrandMark label={t.appName} />}
        </div>
        {renderNav(collapsed)}
        <div className="border-t border-white/10 p-2">
          <button type="button" onClick={toggleNav} aria-expanded={!collapsed} aria-label={collapsed ? t.nv.expand : t.nv.collapse} title={collapsed ? t.nv.expand : undefined}
            className={cn("flex min-h-11 w-full items-center gap-3 rounded-md text-sm font-medium text-navy-100 hover:bg-white/10 hover:text-white", collapsed ? "justify-center px-0" : "px-3")}>
            {collapsed ? <PanelLeftOpen className="size-5 shrink-0 rtl:-scale-x-100" aria-hidden /> : <><PanelLeftClose className="size-5 shrink-0 rtl:-scale-x-100" aria-hidden />{t.nv.collapse}</>}
          </button>
        </div>
      </aside>

      {/* Mobile drawer */}
      {open && <div className="fixed inset-0 z-40 bg-navy-950/60 lg:hidden" onClick={() => setOpen(false)} aria-hidden />}
      <aside id="drawer" inert={!open} className={cn("print:hidden fixed inset-y-0 start-0 z-50 flex w-72 flex-col bg-navy-900 transition-transform lg:hidden", open ? "translate-x-0" : "-translate-x-full rtl:translate-x-full")}>
        <div className="flex h-16 items-center justify-between px-5">
          {companyLogo ? <span className="flex items-center gap-3"><span className="grid h-10 max-w-[6.5rem] place-items-center rounded bg-white px-2"><img src={companyLogo} alt={t.lo.company} className="max-h-8 max-w-full object-contain" data-testid="company-logo" /></span><span className="text-sm font-semibold text-white">{t.appName}</span></span> : <BrandMark label={t.appName} />}
          <button type="button" onClick={() => setOpen(false)} className="grid size-11 place-items-center rounded text-white hover:bg-white/10" aria-label={t.common.close}><X className="size-5" aria-hidden /></button>
        </div>
        {renderNav(false)}
      </aside>

      <div className="flex min-w-0 flex-col">
        <header className="print:hidden sticky top-0 z-30 flex h-16 items-center gap-3 border-b border-slate-200 bg-white/95 px-4 backdrop-blur sm:px-6">
          <button type="button" onClick={() => setOpen(true)} className="grid size-11 place-items-center rounded text-navy-900 hover:bg-brand-50 lg:hidden" aria-label={t.common.menu} aria-expanded={open} aria-controls="drawer">
            <Menu className="size-5" aria-hidden />
          </button>
          <GlobalSearch pages={items.map(({ href, label }) => ({ href, label }))} canCandidates={!gated && can("candidate:view")} />
          <div className="ms-auto flex items-center gap-1 sm:gap-2">
            <button type="button" onClick={() => setLocale(locale === "ar" ? "en" : "ar")} className="min-h-11 rounded px-3 text-sm font-medium text-navy-900 hover:bg-brand-50">{t.common.language}</button>
            <div className="hidden text-end sm:block">
              <p className="text-sm font-medium leading-tight text-slate-900">{me.displayName}</p>
              <p className="text-xs text-slate-500" dir="ltr">{me.email}</p>
            </div>
            <Button variant="ghost" onClick={async () => { await logout(); router.replace("/login"); }} aria-label={t.common.signOut}>
              <LogOut className="size-4 rtl:-scale-x-100" aria-hidden /><span className="hidden sm:inline">{t.common.signOut}</span>
            </Button>
          </div>
        </header>
        <main id="main" className={cn("mx-auto w-full max-w-[1440px] flex-1 p-4 sm:p-6", authed && !gated && can("candidate:create") && "pb-24 sm:pb-24")}>
          {agency && <p className="mb-4 rounded-md bg-gold-100 px-4 py-2 text-sm font-medium text-navy-900 print:hidden" data-testid="agency-banner">{t.tm.agencyBanner.replace("{name}", agency.name)}</p>}
          {children}
        </main>
        {/* The assistant reads dropped files into a draft candidate. Only people who may add candidates see it; the database checks the creation again. */}
        {authed && !gated && can("candidate:create") && <AssistantPanel />}
      </div>
    </div>
  );
}
