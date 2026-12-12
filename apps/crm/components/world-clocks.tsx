"use client";
import { useEffect, useId, useState } from "react";
import { Alert, Button, Card, Input, Skeleton } from "@globe-bridge/ui";
import { ArrowDown, ArrowUp, Clock, Plus, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { clockParts, isKnownZone, type Clock as ClockT } from "@/lib/clocks";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";

/** The owner's list of cities and their local time. The time comes from the browser's own time-zone data, so summer time is automatic. */
export function WorldClocks() {
  const { t, locale } = useI18n();
  const uid = useId();
  const [clocks, setClocks] = useState<ClockT[] | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [now, setNow] = useState<Date | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<ClockT[]>([]);
  const [zone, setZone] = useState("");
  const [label, setLabel] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [zones, setZones] = useState<string[]>([]);

  useEffect(() => {
    api<{ clocks: ClockT[]; canEdit: boolean }>("/api/v1/settings/world-clocks").then((r) => { setClocks(r.clocks); setCanEdit(r.canEdit); }).catch((e) => { setError(errorMessage(t, e)); setClocks([]); });
    setZones((Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? []);
  }, [t]);
  useEffect(() => { setNow(new Date()); const id = setInterval(() => setNow(new Date()), 15_000); return () => clearInterval(id); }, []);

  const c = t.dashx.clocks;
  const startEdit = () => { setDraft(clocks ?? []); setEditing(true); setSaved(false); setError(null); };
  const move = (i: number, d: -1 | 1) => setDraft((x) => { const y = [...x]; const j = i + d; if (j < 0 || j >= y.length) return y; [y[i], y[j]] = [y[j]!, y[i]!]; return y; });
  function add() {
    setError(null);
    if (draft.length >= 12) { setError(c["full"]!); return; }
    if (!isKnownZone(zone) || !label.trim()) { setError(c["zoneBad"]!); return; }
    if (draft.some((x) => x.zone === zone)) { setError(c["zoneBad"]!); return; }
    setDraft((x) => [...x, { zone, label: label.trim() }]); setZone(""); setLabel("");
  }
  async function save() {
    setError(null);
    try {
      const r = await api<{ clocks: ClockT[] }>("/api/v1/settings/world-clocks", { method: "PUT", body: { clocks: draft } });
      setClocks(r.clocks); setEditing(false); setSaved(true);
    } catch (e) { setError(errorMessage(t, e)); }
  }

  return (
    <Card className="p-4" data-testid="world-clocks">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-base font-semibold text-navy-900"><Clock className="size-4" aria-hidden />{c["title"]}</h2>
        {canEdit && !editing && <Button variant="secondary" onClick={startEdit}>{c["edit"]}</Button>}
      </div>
      <p className="mt-1 text-xs text-slate-600">{c["hint"]}</p>
      {error && <div className="mt-2"><Alert tone="danger">{error}</Alert></div>}
      <div aria-live="polite">{saved && <div className="mt-2"><Alert tone="success">{c["saved"]}</Alert></div>}</div>

      {!editing && (
        clocks === null || now === null ? <Skeleton className="mt-3 h-16" /> :
        clocks.length === 0 ? <p className="mt-3 text-sm text-slate-600">{c["none"]}</p> : (
          <ul className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            {clocks.map((k) => {
              const p = clockParts(k.zone, now, locale);
              return (
                <li key={k.zone} className="rounded-md border border-slate-200 p-3" data-testid="world-clock" data-zone={k.zone}>
                  <p className="text-sm font-medium text-slate-700">{k.label}</p>
                  <p className="mt-1 text-2xl font-semibold tabular-nums text-navy-900" dir="ltr">{p.time}</p>
                  <p className="text-xs text-slate-600"><span>{p.day}</span> · <span dir="ltr">{p.offset}</span></p>
                </li>
              );
            })}
          </ul>
        )
      )}

      {editing && (
        <div className="mt-3 space-y-3">
          <ul className="space-y-2">
            {draft.map((k, i) => (
              <li key={k.zone} className="flex flex-wrap items-center gap-2 rounded-md border border-slate-200 p-2 text-sm">
                <span className="min-w-0 flex-1"><strong>{k.label}</strong> <span className="text-slate-600" dir="ltr">{k.zone}</span></span>
                <Button variant="secondary" onClick={() => move(i, -1)} disabled={i === 0} aria-label={`${c["up"]}: ${k.label}`}><ArrowUp className="size-4" aria-hidden /></Button>
                <Button variant="secondary" onClick={() => move(i, 1)} disabled={i === draft.length - 1} aria-label={`${c["down"]}: ${k.label}`}><ArrowDown className="size-4" aria-hidden /></Button>
                <Button variant="secondary" onClick={() => setDraft((x) => x.filter((y) => y.zone !== k.zone))} aria-label={`${c["remove"]}: ${k.label}`}><Trash2 className="size-4" aria-hidden /></Button>
              </li>
            ))}
          </ul>
          <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <div><label htmlFor={`${uid}-z`} className="mb-1 block text-sm font-medium text-slate-800">{c["zone"]}</label>
              <Input id={`${uid}-z`} dir="ltr" list={`${uid}-zl`} value={zone} onChange={(e) => setZone(e.target.value)} placeholder="Europe/Tirane" autoComplete="off" />
              <datalist id={`${uid}-zl`}>{zones.map((z) => <option key={z} value={z} />)}</datalist></div>
            <div><label htmlFor={`${uid}-l`} className="mb-1 block text-sm font-medium text-slate-800">{c["label"]}</label>
              <Input id={`${uid}-l`} value={label} maxLength={40} onChange={(e) => setLabel(e.target.value)} /></div>
            <Button variant="secondary" onClick={add}><Plus className="size-4" aria-hidden />{c["add"]}</Button>
          </div>
          <div className="flex gap-2"><Button onClick={save}>{c["save"]}</Button><Button variant="secondary" onClick={() => setEditing(false)}>{c["done"]}</Button></div>
        </div>
      )}
    </Card>
  );
}
