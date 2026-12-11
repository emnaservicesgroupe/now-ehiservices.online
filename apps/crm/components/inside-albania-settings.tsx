"use client";
import { patch } from "@/lib/patch";
import { useEffect, useState, type FormEvent } from "react";
import { Alert, Button, Card, Field, Select } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";

type Settings = {
  handlerUserId: string | null; handlerName: string | null; departmentId: string | null; problem: string | null;
  options: { users: { id: string; name: string }[]; departments: { id: string; name: string }[] };
};

/** Owner only: who receives requests from people living in Albania, chosen by account id (blueprint §07, C15). */
export function InsideAlbaniaSettings() {
  const { t } = useI18n();
  const [s, setS] = useState<Settings | null>(null);
  const [form, setForm] = useState({ handler: "", department: "" });
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<Settings>("/api/v1/settings/inside-albania")
      .then((r) => { setS(r); setForm({ handler: r.handlerUserId ?? "", department: r.departmentId ?? "" }); })
      .catch((e) => setError(errorMessage(t, e)));
  }, [t]);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setOk(false);
    try {
      const r = await api<Omit<Settings, "options">>("/api/v1/settings/inside-albania", {
        method: "PUT", body: { handlerUserId: form.handler || null, departmentId: form.department || null },
      });
      setS((prev) => (prev ? { ...prev, ...r } : prev)); setOk(true);
    } catch (e2) { setError(errorMessage(t, e2)); } finally { setBusy(false); }
  }

  if (!s && !error) return null;
  return (
    <Card className="p-4" data-testid="inside-albania-settings">
      <h2 className="text-base font-semibold text-navy-900">{t.ia.settings}</h2>
      <p className="mt-1 text-sm text-slate-600">{t.ia.settingsHint}</p>
      {s?.problem && <div className="mt-3"><Alert tone="warning">{t.ia.failed}: {t.ia.problems[s.problem] ?? s.problem}</Alert></div>}
      {error && <div className="mt-3"><Alert tone="danger">{error}</Alert></div>}
      {ok && <div className="mt-3"><Alert tone="success">{t.ia.saved}</Alert></div>}
      {s && (
        <form onSubmit={save} className="mt-3 flex flex-wrap items-end gap-3">
          <Field label={t.ia.handler} htmlFor="ia-handler">
            {(
              <Select id="ia-handler" value={form.handler} onChange={(e) => setForm(patch({ handler: e.target.value }))} className="sm:w-64">
                <option value="">{t.ia.none}</option>
                {s.options.users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </Select>
            )}
          </Field>
          <Field label={t.ia.department} htmlFor="ia-department">
            {(
              <Select id="ia-department" value={form.department} onChange={(e) => setForm(patch({ department: e.target.value }))} className="sm:w-64">
                <option value="">{t.ia.none}</option>
                {s.options.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </Select>
            )}
          </Field>
          <Button type="submit" variant="secondary" loading={busy}>{t.ia.save}</Button>
        </form>
      )}
    </Card>
  );
}
