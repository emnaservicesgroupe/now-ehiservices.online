"use client";
import { useEffect, useId, useRef, useState } from "react";
import { ImageUp, Trash2 } from "lucide-react";
import { Alert, Button, Card, cn } from "@globe-bridge/ui";
import { api, apiBlob, apiUpload, ApiError } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { useI18n } from "@/lib/i18n-context";

export type LogoKind = "entity" | "agency" | "recruiter" | "employer";

// One object URL per logo for the session. A change made here announces itself so every place showing that logo
// (the sidebar, a list row, the editor) reloads it.
const cache = new Map<string, Promise<string | null>>();
const EVT = "gb-logo-changed";
const keyOf = (kind: LogoKind, id: string) => `${kind}:${id}`;

function fetchLogo(kind: LogoKind, id: string): Promise<string | null> {
  const k = keyOf(kind, id);
  let p = cache.get(k);
  if (!p) {
    p = apiBlob(`/api/v1/logos/${kind}/${id}`).then(({ blob }) => URL.createObjectURL(blob)).catch(() => null);
    cache.set(k, p);
  }
  return p;
}
function changed(kind: LogoKind, id: string) {
  const k = keyOf(kind, id);
  void cache.get(k)?.then((u) => { if (u) URL.revokeObjectURL(u); });
  cache.delete(k);
  window.dispatchEvent(new CustomEvent(EVT, { detail: k }));
}

export function useLogo(kind: LogoKind, id: string | null | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!id) return;
    const on = (e: Event) => { if ((e as CustomEvent).detail === keyOf(kind, id)) setTick((n) => n + 1); };
    window.addEventListener(EVT, on);
    return () => window.removeEventListener(EVT, on);
  }, [kind, id]);
  useEffect(() => {
    let alive = true;
    if (!id) { setUrl(null); return; }
    void fetchLogo(kind, id).then((u) => { if (alive) setUrl(u); });
    return () => { alive = false; };
  }, [kind, id, tick]);
  return url;
}

/** The logo if there is one; nothing otherwise (never a broken image). */
export function LogoImage({ kind, id, alt, className }: { kind: LogoKind; id: string | null | undefined; alt: string; className?: string }) {
  const url = useLogo(kind, id);
  if (!url) return null;
  // eslint-disable-next-line @next/next/no-img-element -- a private object URL, not an optimisable public image
  return <img src={url} alt={alt} className={cn("object-contain", className)} data-testid="logo-img" />;
}

/** Logo card: shows the current logo; whoever may edit the record uploads or removes it. */
export function LogoEditor({ kind, id, name, canEdit, title, hint }: { kind: LogoKind; id: string; name: string; canEdit: boolean; title?: string; hint?: string }) {
  const { t } = useI18n();
  const uid = useId();
  const input = useRef<HTMLInputElement>(null);
  const url = useLogo(kind, id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  async function upload(file: File) {
    setBusy(true); setError(null); setOk(null);
    try {
      if (!["image/png", "image/jpeg"].includes(file.type)) throw new ApiError(415, "logo.unsupported_type", "");
      if (file.size > 2 * 1024 * 1024) throw new ApiError(413, "logo.too_large", "");
      await apiUpload(`/api/v1/logos/${kind}/${id}`, file);
      changed(kind, id); setOk(t.lo.saved);
    } catch (e) { setError(errorMessage(t, e)); } finally { setBusy(false); if (input.current) input.current.value = ""; }
  }
  async function remove() {
    setBusy(true); setError(null); setOk(null);
    try { await api(`/api/v1/logos/${kind}/${id}`, { method: "DELETE" }); changed(kind, id); setOk(t.lo.removed); }
    catch (e) { setError(errorMessage(t, e)); } finally { setBusy(false); }
  }

  return (
    <Card className="p-4 sm:p-6" data-testid="logo-card" data-kind={kind}>
      <h2 className="text-base font-semibold text-navy-900">{title ?? t.lo.title}</h2>
      <div className="mt-3 flex flex-wrap items-center gap-4">
        <div className="grid h-20 w-60 place-items-center rounded-md border border-dashed border-slate-300 bg-slate-50 p-2">
          {/* eslint-disable-next-line @next/next/no-img-element -- private object URL */}
          {url ? <img src={url} alt={`${t.lo.logoOf} ${name}`} className="max-h-full max-w-full object-contain" data-testid="logo-img" />
               : <span className="text-sm text-slate-600">{t.lo.none}</span>}
        </div>
        {canEdit && (
          <div className="flex flex-wrap items-center gap-2">
            <input ref={input} id={`${uid}-f`} type="file" accept="image/png,image/jpeg" className="sr-only" aria-label={t.lo.upload}
              onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }} />
            <Button variant="secondary" loading={busy} onClick={() => input.current?.click()}><ImageUp className="size-4" aria-hidden />{url ? t.lo.replace : t.lo.upload}</Button>
            {url && <Button variant="ghost" loading={busy} onClick={() => void remove()}><Trash2 className="size-4" aria-hidden />{t.lo.remove}</Button>}
          </div>
        )}
      </div>
      <p className="mt-2 text-xs text-slate-600">{hint ?? t.lo.hint}</p>
      {error && <div className="mt-3"><Alert tone="danger">{error}</Alert></div>}
      {ok && <div className="mt-3" aria-live="polite"><Alert tone="success">{ok}</Alert></div>}
    </Card>
  );
}
