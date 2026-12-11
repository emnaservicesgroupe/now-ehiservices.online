"use client";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Alert, Button, Card, EmptyState, Field, Input, Select, Skeleton, StatusChip } from "@globe-bridge/ui";
import { Copy } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { fmt } from "@/lib/i18n";
import { errorMessage } from "@/lib/errors";
import { day } from "@/lib/prices";
import { ConfirmButton } from "@/components/confirm-button";
import { PERMISSIONS, SCOPES, setupUrl, type ScopeKind, type SetupLink, type TeamAccount, type TeamOverview } from "@/lib/team";

type MfaCode = { enrollmentCode: string; expiresAt: string };

/** The two-factor setup code, shown once right after the owner issues it (security audit A2/A3). */
function MfaCodeBox({ name, code }: { name: string; code: MfaCode }) {
  const { t, locale } = useI18n();
  const [copied, setCopied] = useState(false);
  const until = new Date(code.expiresAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Tirane" });
  return (
    <Alert tone="success">
      <div className="space-y-2" data-testid="mfa-code-box">
        <p className="font-semibold">{fmt(t.tm.mfaCodeReady, { name, until })}</p>
        <p className="font-mono text-lg tracking-wider" dir="ltr" data-testid="mfa-code">{code.enrollmentCode}</p>
        <p className="text-sm">{t.tm.mfaCodeHow}</p>
        <Button variant="secondary" onClick={() => { void navigator.clipboard?.writeText(code.enrollmentCode).then(() => setCopied(true)); }}>
          <Copy className="size-4" aria-hidden />{copied ? t.sh.copied : t.sh.copy}
        </Button>
      </div>
    </Alert>
  );
}

/** The setup link, shown once right after it is made, with copy / WhatsApp / e-mail. */
function LinkBox({ name, email, link }: { name: string; email: string; link: SetupLink }) {
  const { t, locale } = useI18n();
  const [copied, setCopied] = useState(false);
  const url = setupUrl(link.setupCode);
  const text = fmt(t.tm.message, { name, url });
  return (
    <Alert tone="success">
      <div className="space-y-2" data-testid="setup-link-box">
        <p className="font-semibold">{fmt(t.tm.linkReady, { name, until: day(link.setupUntil.slice(0, 10), locale) })}</p>
        <p className="text-sm">{t.tm.linkOnce}</p>
        <Input readOnly value={url} dir="ltr" aria-label={t.tm.link} data-testid="setup-link" onFocus={(e) => e.currentTarget.select()} />
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => { void navigator.clipboard?.writeText(url).then(() => setCopied(true)); }}>
            <Copy className="size-4" aria-hidden />{copied ? t.sh.copied : t.sh.copy}
          </Button>
          <a className="inline-flex min-h-11 items-center rounded-md px-3 text-sm font-medium text-navy-900 underline" href={`https://wa.me/?text=${encodeURIComponent(text)}`} target="_blank" rel="noreferrer">WhatsApp</a>
          <a className="inline-flex min-h-11 items-center rounded-md px-3 text-sm font-medium text-navy-900 underline" href={`mailto:${email}?subject=${encodeURIComponent(t.tm.mailSubject)}&body=${encodeURIComponent(text)}`}>{t.tm.email}</a>
        </div>
      </div>
    </Alert>
  );
}

function GrantForm({ account, data, onSaved }: { account: TeamAccount; data: TeamOverview; onSaved: (o: TeamOverview) => void }) {
  const { t } = useI18n();
  const uid = useId();
  const [permission, setPermission] = useState<string>(PERMISSIONS[0]);
  const [scopeKind, setScopeKind] = useState<ScopeKind>(data.departments.length ? "department" : "all");
  const [scopeRef, setScopeRef] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refs = scopeKind === "department" ? data.departments : scopeKind === "agency" ? data.agencies : [];
  useEffect(() => { setScopeRef(refs[0]?.id ?? ""); }, [scopeKind]); // eslint-disable-line react-hooks/exhaustive-deps

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      const body: Record<string, string> = { permission, scopeKind };
      if (scopeKind === "department" || scopeKind === "agency") body.scopeRef = scopeRef;
      onSaved(await api<TeamOverview>(`/api/v1/team/${account.id}/grants`, { method: "POST", body }));
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }

  return (
    <form onSubmit={submit} className="grid gap-3 rounded-md bg-slate-50 p-3 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end" data-testid="grant-form">
      {error && <div className="sm:col-span-4"><Alert tone="danger">{error}</Alert></div>}
      <Field label={t.tm.permission} htmlFor={`${uid}-p`}>
        <Select id={`${uid}-p`} value={permission} onChange={(e) => setPermission(e.target.value)} data-testid="grant-permission">
          {PERMISSIONS.map((p) => <option key={p} value={p}>{t.tm.perms[p] ?? p}</option>)}
        </Select>
      </Field>
      <Field label={t.tm.scope} htmlFor={`${uid}-s`}>
        <Select id={`${uid}-s`} value={scopeKind} onChange={(e) => setScopeKind(e.target.value as ScopeKind)} data-testid="grant-scope">
          {SCOPES.map((s) => <option key={s} value={s}>{t.tm.scopes[s]}</option>)}
        </Select>
      </Field>
      {refs.length > 0 ? (
        <Field label={scopeKind === "agency" ? t.tm.agency : t.tm.department} htmlFor={`${uid}-r`}>
          <Select id={`${uid}-r`} value={scopeRef} onChange={(e) => setScopeRef(e.target.value)} data-testid="grant-ref">
            {refs.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </Select>
        </Field>
      ) : <div />}
      <Button type="submit" loading={busy} data-testid="grant-add">{t.tm.add}</Button>
    </form>
  );
}

function AccountRow({ a, data, onChange }: { a: TeamAccount; data: TeamOverview; onChange: (o: TeamOverview) => void }) {
  const { t, locale } = useI18n();
  const [link, setLink] = useState<SetupLink | null>(null);
  const [mfa, setMfa] = useState<MfaCode | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const label = (perm: string) => t.tm.perms[perm] ?? perm.replace(":", ": ").replace(/_/g, " ");
  const shown = all ? a.grants : a.grants.slice(0, 8);

  async function run<T>(key: string, fn: () => Promise<T>) {
    setBusy(key); setError(null);
    try { return await fn(); } catch (e) { setError(errorMessage(t, e)); return null; } finally { setBusy(null); }
  }
  const mfaCode = () => run("mfa", async () => setMfa(await api<MfaCode>(`/api/v1/users/${a.id}/mfa-enrollment`, { method: "POST", body: {} })));
  const newLink = () => run("link", async () => setLink(await api<SetupLink>(`/api/v1/team/${a.id}/setup-link`, { method: "POST", body: {} })));
  const status = (active: boolean) => run("status", async () => onChange(await api<TeamOverview>(`/api/v1/team/${a.id}/status`, { method: "POST", body: { active } })));
  const revoke = (g: string) => run(g, async () => onChange(await api<TeamOverview>(`/api/v1/team/grants/${g}/revoke`, { method: "POST", body: {} })));

  return (
    <li className="space-y-3 px-4 py-4" data-testid="team-account" data-email={a.email}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-semibold text-navy-900"><bdi>{a.displayName}</bdi></p>
          <p className="text-sm text-slate-700" dir="ltr">{a.email}</p>
          {a.agency && <p className="text-sm text-slate-700">{fmt(t.tm.agencyAccount, { name: a.agency.name })}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {a.isOwner && <StatusChip tone="credit">{t.tm.owner}</StatusChip>}
          <StatusChip tone={a.status === "active" ? "success" : "neutral"}>{t.tm.status[a.status]}</StatusChip>
          {!a.isOwner && !a.hasPassword && <span data-testid="awaiting-setup"><StatusChip tone="attention">{a.setupLinkUntil ? fmt(t.tm.awaiting, { date: day(a.setupLinkUntil.slice(0, 10), locale) }) : t.tm.noPassword}</StatusChip></span>}
        </div>
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {link && <LinkBox name={a.displayName} email={a.email} link={link} />}
      {mfa && <MfaCodeBox name={a.displayName} code={mfa} />}
      {!a.isOwner && (
        <>
          <div>
            <p className="text-sm font-medium text-navy-900">{t.tm.access}</p>
            {a.grants.length === 0 ? <p className="text-sm text-slate-600">{t.tm.noAccess}</p> : (
              <ul className="mt-1 flex flex-wrap gap-2">
                {shown.map((g) => (
                  <li key={g.id} className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white ps-3 text-sm" data-testid="grant-chip">
                    <span>{label(g.permission)} · {g.scopeName ? <bdi>{g.scopeName}</bdi> : t.tm.scopes[g.scopeKind]}</span>
                    <button type="button" onClick={() => void revoke(g.id)} disabled={busy === g.id} className="grid size-9 place-items-center rounded-full text-slate-600 hover:bg-slate-100" aria-label={fmt(t.tm.remove, { what: label(g.permission) })} data-testid="grant-revoke">×</button>
                  </li>
                ))}
                {a.grants.length > 8 && (
                  <li><button type="button" className="min-h-9 rounded-full px-3 text-sm font-medium text-navy-900 underline" onClick={() => setAll((x) => !x)} data-testid="grants-more">
                    {all ? t.tm.showLess : fmt(t.tm.showAll, { n: String(a.grants.length) })}
                  </button></li>
                )}
              </ul>
            )}
          </div>
          {open ? <GrantForm account={a} data={data} onSaved={(o) => { onChange(o); }} /> : null}
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => setOpen((x) => !x)} data-testid="grant-toggle">{open ? t.tm.done : t.tm.giveAccess}</Button>
            {a.hasPassword && a.status === "active" && <ConfirmButton label={t.tm.mfaCode} confirm={t.tm.mfaCodeConfirm} busy={busy === "mfa"} onConfirm={() => void mfaCode()} />}
            {!a.hasPassword && <Button variant="ghost" loading={busy === "link"} onClick={() => void newLink()} data-testid="new-setup-link">{t.tm.newLink}</Button>}
            {a.status === "active"
              ? <ConfirmButton label={t.tm.disable} confirm={t.tm.disableConfirm} busy={busy === "status"} onConfirm={() => void status(false)} />
              : <Button variant="ghost" loading={busy === "status"} onClick={() => void status(true)} data-testid="account-enable">{t.tm.enable}</Button>}
          </div>
        </>
      )}
    </li>
  );
}

/** Owner only: open staff and agency accounts, hand over a setup link, decide who sees which department. */
export default function TeamPage() {
  const { t } = useI18n();
  const { state } = useAuth();
  const router = useRouter();
  const uid = useId();
  const isOwner = state.status === "authed" && state.me.isOwner;
  const [data, setData] = useState<TeamOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ email: "", displayName: "", agencyId: "" });
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ name: string; email: string; link: SetupLink } | null>(null);

  useEffect(() => { if (state.status === "authed" && !state.me.isOwner) router.replace("/"); }, [state, router]);
  const load = useCallback(async () => {
    try { setData(await api<TeamOverview>("/api/v1/team")); } catch (e) { setError(errorMessage(t, e)); }
  }, [t]);
  useEffect(() => { if (isOwner) void load(); }, [isOwner, load]);

  async function create(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null); setMade(null);
    try {
      const body: Record<string, string> = { email: form.email.trim(), displayName: form.displayName.trim() };
      if (form.agencyId) body.agencyId = form.agencyId;
      const link = await api<SetupLink>("/api/v1/team/accounts", { method: "POST", body });
      setMade({ name: body.displayName!, email: body.email!, link });
      setForm({ email: "", displayName: "", agencyId: "" });
      await load();
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }

  if (!isOwner) return null;
  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <header>
        <h1 className="text-2xl font-semibold text-navy-900">{t.tm.title}</h1>
        <p className="mt-1 max-w-2xl text-sm text-slate-700">{t.tm.intro}</p>
      </header>
      {error && <Alert tone="danger">{error}</Alert>}

      <Card className="space-y-4 p-4">
        <h2 className="text-lg font-semibold text-navy-900">{t.tm.newAccount}</h2>
        <form onSubmit={create} className="grid gap-3 sm:grid-cols-3 sm:items-end" data-testid="account-form">
          <Field label={t.tm.name} htmlFor={`${uid}-n`}><Input id={`${uid}-n`} required minLength={2} value={form.displayName} onChange={(e) => setForm((f) => ({ ...f, displayName: e.target.value }))} /></Field>
          <Field label={t.tm.email} htmlFor={`${uid}-m`}><Input id={`${uid}-m`} type="email" required dir="ltr" value={form.email} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} /></Field>
          <Field label={t.tm.kind} hint={t.tm.kindHint} htmlFor={`${uid}-a`}>
            <Select id={`${uid}-a`} value={form.agencyId} onChange={(e) => setForm((f) => ({ ...f, agencyId: e.target.value }))} data-testid="account-agency">
              <option value="">{t.tm.staff}</option>
              {(data?.agencies ?? []).map((a) => <option key={a.id} value={a.id}>{fmt(t.tm.agencyOption, { name: a.name })}</option>)}
            </Select>
          </Field>
          <div className="sm:col-span-3"><Button type="submit" loading={busy} data-testid="account-create">{t.tm.create}</Button></div>
        </form>
        {made && <LinkBox name={made.name} email={made.email} link={made.link} />}
      </Card>

      {data === null && !error ? <Skeleton className="h-24" /> : !data || data.accounts.length === 0 ? (
        <EmptyState title={t.tm.emptyTitle} body={t.tm.emptyBody} />
      ) : (
        <Card className="p-0">
          <ul className="divide-y divide-slate-100">
            {data.accounts.map((a) => <AccountRow key={a.id} a={a} data={data} onChange={setData} />)}
          </ul>
        </Card>
      )}
    </div>
  );
}
