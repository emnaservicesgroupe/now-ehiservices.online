import * as React from "react";
import { AlertTriangle, CheckCircle2, Circle, Clock, Info, Loader2, XCircle } from "lucide-react";

export const cn = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(" ");

// ------------------------------------------------------------------ Button (touch target >= 44px)
type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger" | "gold";
  size?: "md" | "sm";
  loading?: boolean;
};
const variants: Record<NonNullable<ButtonProps["variant"]>, string> = {
  primary: "bg-navy-900 text-white hover:bg-navy-800 disabled:bg-navy-900/50",
  secondary: "bg-white text-navy-900 border border-navy-900/25 hover:bg-brand-50 disabled:text-navy-900/40",
  ghost: "text-navy-900 hover:bg-brand-50 disabled:text-navy-900/40",
  danger: "bg-red-800 text-white hover:bg-red-900 disabled:bg-red-800/50",
  gold: "bg-gold-500 text-navy-900 hover:brightness-95 disabled:opacity-60", // navy on gold = 5.76:1
};
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "primary", size = "md", loading, className, children, disabled, type = "button", ...rest }, ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cn(
        "inline-flex items-center justify-center gap-2 rounded-md font-medium transition-colors disabled:cursor-not-allowed",
        size === "md" ? "min-h-11 px-4 text-sm" : "min-h-9 px-3 text-sm",
        variants[variant], className,
      )}
      {...rest}
    >
      {loading && <Loader2 className="size-4 animate-spin" aria-hidden />}
      {children}
    </button>
  );
});

// ------------------------------------------------------------------ Status chip: label + icon + colour
export type Tone = "neutral" | "info" | "success" | "done" | "warning" | "attention" | "danger" | "credit";
const toneIcon: Record<Tone, React.ComponentType<{ className?: string; "aria-hidden"?: boolean }>> = {
  neutral: Circle, info: Info, success: CheckCircle2, done: CheckCircle2, warning: Clock, attention: AlertTriangle, danger: XCircle, credit: Info,
};
export function StatusChip({ tone, children, className }: { tone: Tone; children: React.ReactNode; className?: string }) {
  const Icon = toneIcon[tone];
  return (
    <span className={cn(`gb-tone-${tone} inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap`, className)}>
      <Icon className="size-3.5" aria-hidden />
      {children}
    </span>
  );
}

// ------------------------------------------------------------------ Surfaces
export const Card = ({ className, ...p }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("rounded-lg border border-slate-200 bg-white shadow-card", className)} {...p} />
);

export function StatCard({ label, value, hint, href, loading }: { label: string; value: React.ReactNode; hint?: string; href?: string; loading?: boolean }) {
  const body = (
    <>
      <p className="text-sm text-slate-600">{label}</p>
      <p className="mt-1 text-3xl font-semibold tabular-nums text-navy-900">
        {loading ? <Skeleton className="h-8 w-16" /> : value}
      </p>
      {hint && <p className="mt-1 text-xs text-slate-500">{hint}</p>}
    </>
  );
  return href ? (
    <a href={href} className="block rounded-lg border border-slate-200 bg-white p-4 shadow-card transition hover:border-gold-500 hover:shadow-pop">{body}</a>
  ) : (
    <Card className="p-4">{body}</Card>
  );
}

export const Skeleton = ({ className }: { className?: string }) => (
  <span aria-hidden className={cn("block animate-pulse rounded bg-slate-200", className)} />
);

export function EmptyState({ title, body, action }: { title: string; body?: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-14 text-center">
      <div className="grid size-12 place-items-center rounded-full bg-brand-50 text-navy-900"><Info className="size-6" aria-hidden /></div>
      <h3 className="text-base font-semibold text-navy-900">{title}</h3>
      {body && <p className="max-w-md text-sm text-slate-600">{body}</p>}
      {action}
    </div>
  );
}

export function Alert({ tone = "danger", title, children }: { tone?: "danger" | "info" | "success" | "warning"; title?: string; children?: React.ReactNode }) {
  return (
    <div role={tone === "danger" ? "alert" : "status"} className={cn(`gb-tone-${tone} rounded-md border px-4 py-3 text-sm`, tone === "danger" ? "border-red-200" : "border-transparent")}>
      {title && <p className="font-semibold">{title}</p>}
      {children && <div className={title ? "mt-0.5" : ""}>{children}</div>}
    </div>
  );
}

// ------------------------------------------------------------------ Forms
export function Field({ label, error, hint, children, htmlFor }: { label: string; error?: string | undefined; hint?: string | undefined; children: React.ReactNode; htmlFor: string }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={htmlFor} className="block text-sm font-medium text-slate-800">{label}</label>
      {children}
      {hint && !error && <p id={`${htmlFor}-hint`} className="text-xs text-slate-500">{hint}</p>}
      {error && <p id={`${htmlFor}-err`} role="alert" className="text-xs font-medium text-red-800">{error}</p>}
    </div>
  );
}
const control = "block w-full min-h-11 rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-navy-900 aria-[invalid=true]:border-red-700";
export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...p }, ref) {
  return <input ref={ref} className={cn(control, className)} {...p} />;
});
export const Select = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(function Select({ className, ...p }, ref) {
  return <select ref={ref} className={cn(control, "gb-select", className)} {...p} />;
});

// ------------------------------------------------------------------ Brand mark
// The real Globe Bridge logo (served from each app's /brand/logo.png). It is drawn on a white
// plate so the navy lettering stays readable on the navy sidebar. An owner-uploaded entity logo
// (Settings → Branding) still overrides it where the app supports that (CRM sidebar).
const BRAND_HEIGHT = { sm: "h-8", md: "h-10", lg: "h-14" } as const;
export function BrandMark({ className, label = "Globe Bridge", size = "md", variant = "full" }: { className?: string; label?: string; size?: keyof typeof BRAND_HEIGHT; variant?: "full" | "mark" }) {
  if (variant === "mark") {
    // The monogram alone, for the folded menu.
    return (
      <span className={cn("inline-flex shrink-0 overflow-hidden rounded-lg bg-white p-0.5 shadow-sm ring-1 ring-black/5", className)}>
        <img src="/brand/logo-mark.png" width={192} height={192} alt={label} className={cn("aspect-square w-auto max-w-full", BRAND_HEIGHT[size])} />
      </span>
    );
  }
  return (
    <span className={cn("inline-flex shrink-0 items-center overflow-hidden rounded-xl bg-white p-1 shadow-sm ring-1 ring-black/5", className)}>
      <img src="/brand/logo.png" width={542} height={112} alt={label} className={cn("w-auto max-w-full", BRAND_HEIGHT[size])} />
    </span>
  );
}
