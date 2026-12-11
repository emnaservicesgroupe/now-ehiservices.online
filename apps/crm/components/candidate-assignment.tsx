"use client";
import { patch } from "@/lib/patch";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Alert, Button, Card, Field, Input, Select, Skeleton } from "@globe-bridge/ui";
import { UserCog } from "lucide-react";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";

type Ref = { id: string; name: string } | null;
type Change = { from: Ref; to: Ref };
type Assignment = {
  candidateId: string; version: number; creator: Ref; owner: Ref; assignee: Ref; department: Ref; canReassign: boolean;
  history: { id: string; changedAt: string; changedBy: Ref; reason: string; assignee: Change; owner: Change; department: Change }[];
};
type Options = { users: { id: string; name: string }[]; departments: { id: string; name: string }[] };

/** Who created, owns and handles the file, and its department. Only the owner reassigns, with a reason (blueprint C03). */
export function CandidateAssignment({ candidateId, refreshKey, onChanged }: { candidateId: string; refreshKey: string; onChanged: () => void }) {
  const { t, f, date } = useI18n();
  const [a, setA] = useState<Assignment | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const [opts, setOpts] = useState<Options | null>(null);
  const [form, setForm] = useState({ assignee: "", owner: "", department: "", reason: "" });
  const [busy, setBusy] = useState(false);
  const key = useRef<string>("");

  const load = useCallback(async () => {
    try { setA(await api<Assignment>(`/api/v1/candidates/${candidateId}/assignment`)); }
    catch (e) { setError(errorMessage(t, e)); }
  }, [candidateId, t]);
  useEffect(() => { void load(); }, [load, refreshKey]);

  async function open() {
    if (!a) return;
    setError(null); setOk(false);
    try {
      setOpts(await api<Options>(`/api/v1/candidates/${candidateId}/assignment/options`));
      setForm({ assignee: a.assignee?.id ?? "", owner: a.owner?.id ?? "", department: a.department?.id ?? "", reason: "" });
      key.current = crypto.randomUUID();
    } catch (e) { setError(errorMessage(t, e)); }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!a) return;
    setBusy(true); setError(null);
    try {
      const x = await api<Assignment>(`/api/v1/candidates/${candidateId}/reassign`, {
        method: "POST", idempotencyKey: key.current,
        body: { version: a.version, assigneeUserId: form.assignee || null, ownerUserId: form.owner || null, departmentId: form.department || null, reason: form.reason },
      });
      setA(x); setOpts(null); setOk(true); onChanged();
    } catch (err) {
      setError(errorMessage(t, err));
      key.current = crypto.randomUUID(); // a refused attempt is not replayed: the next try is a new request
    } finally { setBusy(false); }
  }

  const name = (r: Ref, empty: string) => r?.name ?? empty;
  const row = (label: string, value: string) => (
    <div><dt className="text-xs text-slate-500">{label}</dt><dd className="font-medium text-navy-900">{value}</dd></div>
  );
  const changes = (h: Assignment["history"][number]) => [
    [t.asg.assignee, h.assignee, t.asg.none], [t.asg.owner, h.owner, t.asg.none], [t.asg.department, h.department, t.asg.noDept],
  ].filter(([, c]) => (c as Change).from?.id !== (c as Change).to?.id)
    .map(([label, c, empty]) => `${label}: ${f(t.asg.from, { a: name((c as Change).from, empty as string), b: name((c as Change).to, empty as string) })}`);

  return (
    <Card className="p-4 sm:p-6">
      <section aria-labelledby="asg-title" data-testid="candidate-assignment" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="asg-title" className="text-lg font-semibold text-navy-900">{t.asg.title}</h2>
          {a?.canReassign && !opts && <Button variant="secondary" onClick={open}><UserCog className="size-4" aria-hidden />{t.asg.reassign}</Button>}
        </div>
        {error && <Alert tone="danger">{error}</Alert>}
        {ok && <Alert tone="success">{t.asg.saved}</Alert>}
        {!a ? <div role="status" aria-label={t.common.loading}><Skeleton className="h-12" /></div> : (
          <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
            {row(t.asg.assignee, name(a.assignee, t.asg.none))}
            {row(t.asg.owner, name(a.owner, t.asg.none))}
            {row(t.asg.department, name(a.department, t.asg.noDept))}
            {row(t.asg.creator, name(a.creator, t.asg.none))}
          </dl>
        )}
        {opts && (
          <form onSubmit={save} className="grid gap-3 rounded-lg border border-slate-200 p-3 sm:grid-cols-3" noValidate>
            <Field label={t.asg.assignee} htmlFor="asg-assignee">
              <Select id="asg-assignee" value={form.assignee} onChange={(e) => setForm(patch({ assignee: e.target.value }))}>
                <option value="">{t.asg.none}</option>
                {opts.users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </Select>
            </Field>
            <Field label={t.asg.owner} htmlFor="asg-owner">
              <Select id="asg-owner" value={form.owner} onChange={(e) => setForm(patch({ owner: e.target.value }))}>
                <option value="">{t.asg.none}</option>
                {opts.users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </Select>
            </Field>
            <Field label={t.asg.department} htmlFor="asg-dept">
              <Select id="asg-dept" value={form.department} onChange={(e) => setForm(patch({ department: e.target.value }))}>
                <option value="">{t.asg.noDept}</option>
                {opts.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </Select>
            </Field>
            <div className="sm:col-span-3">
              <Field label={t.asg.reason} htmlFor="asg-reason" hint={t.asg.reasonHint}>
                <Input id="asg-reason" required minLength={3} maxLength={500} value={form.reason} onChange={(e) => setForm(patch({ reason: e.target.value }))} />
              </Field>
            </div>
            <div className="flex flex-wrap justify-end gap-2 sm:col-span-3">
              <Button type="button" variant="secondary" onClick={() => setOpts(null)}>{t.common.cancel}</Button>
              <Button type="submit" loading={busy} disabled={form.reason.trim().length < 3}>{t.asg.save}</Button>
            </div>
          </form>
        )}
        {a && (
          <details className="text-sm">
            <summary className="min-h-11 cursor-pointer py-2 font-medium text-navy-900">{t.asg.history} ({a.history.length})</summary>
            {a.history.length === 0 ? <p className="text-slate-500">{t.asg.noHistory}</p> : (
              <ol className="divide-y divide-slate-100" data-testid="assignment-history">
                {a.history.map((h) => (
                  <li key={h.id} className="py-2">
                    <p className="text-slate-600">{date(h.changedAt)} · {name(h.changedBy, "—")}</p>
                    {changes(h).map((line) => <p key={line} className="text-navy-900">{line}</p>)}
                    <p className="text-slate-600">{t.asg.reason}: {h.reason}</p>
                  </li>
                ))}
              </ol>
            )}
          </details>
        )}
      </section>
    </Card>
  );
}
