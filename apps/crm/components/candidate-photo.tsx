"use client";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Alert, Button, Card, Skeleton } from "@globe-bridge/ui";
import { Camera, UserRound } from "lucide-react";
import { api, apiBlob, apiUpload, ApiError } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";

const MAX_BYTES = 3 * 1024 * 1024;

/** The candidate's passport-style photo. The picture is fetched with the user's token (it is private), shown as a 3:4 portrait,
 *  and replaced by uploading a new one — earlier photos stay in the history on the server. */
export function CandidatePhoto({ candidateId, name, canUpload, onChanged }: { candidateId: string; name: string; canUpload: boolean; onChanged?: () => void }) {
  const { t, f } = useI18n();
  const uid = useId();
  const input = useRef<HTMLInputElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [state, setState] = useState<"loading" | "ready">("loading");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const current = useRef<string | null>(null);

  const show = (next: string | null) => {
    if (current.current) URL.revokeObjectURL(current.current);
    current.current = next;
    setUrl(next);
  };
  const load = useCallback(async () => {
    try {
      const { blob } = await apiBlob(`/api/v1/candidates/${candidateId}/photo`);
      show(URL.createObjectURL(blob));
    } catch (e) {
      show(null);
      if (!(e instanceof ApiError && e.status === 404)) setError(errorMessage(t, e));
    } finally { setState("ready"); }
  }, [candidateId, t]);
  useEffect(() => { void load(); return () => { if (current.current) URL.revokeObjectURL(current.current); }; }, [load]);

  async function pick(file: File | undefined) {
    if (!file) return;
    setError(null); setOk(false);
    if (file.size > MAX_BYTES) { setError(t.errors["payload_too_large"]!); return; }
    if (file.type !== "image/jpeg" && file.type !== "image/png") { setError(t.errors["photo.unsupported_type"]!); return; }
    setBusy(true);
    try {
      await apiUpload(`/api/v1/candidates/${candidateId}/photo`, file);
      await load(); setOk(true); onChanged?.();
    } catch (e) { setError(errorMessage(t, e)); }
    finally { setBusy(false); if (input.current) input.current.value = ""; }
  }

  return (
    <Card className="p-4 sm:p-6" aria-labelledby={`${uid}-h`}>
      <h2 id={`${uid}-h`} className="text-lg font-semibold text-navy-900">{t.photo.title}</h2>
      <div className="mt-3 flex items-start gap-4">
        <div className="relative aspect-[3/4] w-28 shrink-0 overflow-hidden rounded-md border border-slate-200 bg-brand-50 sm:w-32" data-testid="photo-frame">
          {state === "loading" ? <Skeleton className="size-full" /> : url ? (
            // eslint-disable-next-line @next/next/no-img-element -- a private blob URL: next/image cannot optimise it
            <img src={url} alt={f(t.photo.alt, { name })} className="size-full object-cover" data-testid="photo-img" />
          ) : (
            <span className="flex size-full flex-col items-center justify-center gap-1 text-slate-700"><UserRound className="size-10" aria-hidden /><span className="px-1 text-center text-xs">{t.photo.none}</span></span>
          )}
        </div>
        <div className="min-w-0 space-y-2">
          {canUpload && (
            <>
              <input ref={input} id={`${uid}-f`} type="file" accept="image/jpeg,image/png" className="sr-only" onChange={(e) => void pick(e.target.files?.[0])} aria-label={url ? t.photo.replace : t.photo.upload} />
              <Button variant="secondary" loading={busy} onClick={() => input.current?.click()}>
                <Camera className="size-4" aria-hidden />{busy ? t.photo.uploading : url ? t.photo.replace : t.photo.upload}
              </Button>
              <p className="text-xs text-slate-600">{t.photo.hint}</p>
            </>
          )}
          {ok && <div aria-live="polite"><Alert tone="success">{t.photo.saved}</Alert></div>}
          {error && <Alert tone="danger">{error}</Alert>}
        </div>
      </div>
    </Card>
  );
}
