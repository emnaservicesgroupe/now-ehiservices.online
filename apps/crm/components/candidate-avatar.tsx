"use client";
import { useEffect, useRef, useState } from "react";
import { apiBlob } from "@/lib/api";
import { cn } from "@globe-bridge/ui";

// Thumbnail object-URLs live for the session, keyed by the PHOTO id: a new upload has a new id, so it is fetched fresh,
// and an unchanged photo is never downloaded twice while paging, filtering or switching between table and cards.
const cache = new Map<string, string>();
const inFlight = new Map<string, Promise<string | null>>();

function fetchThumb(candidateId: string, photoId: string): Promise<string | null> {
  const hit = cache.get(photoId);
  if (hit) return Promise.resolve(hit);
  let p = inFlight.get(photoId);
  if (!p) {
    p = apiBlob(`/api/v1/candidates/${candidateId}/photo/thumb`)
      .then(({ blob }) => { const u = URL.createObjectURL(blob); cache.set(photoId, u); return u; })
      .catch(() => null)
      .finally(() => inFlight.delete(photoId));
    inFlight.set(photoId, p);
  }
  return p;
}

const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("");

/** Round photo, or the person's initials when there is no photo. The picture is requested only when the avatar scrolls into view. */
export function CandidateAvatar({ candidateId, photoId, name, className }: { candidateId: string; photoId: string | null | undefined; name: string; className?: string }) {
  const box = useRef<HTMLSpanElement>(null);
  const [src, setSrc] = useState<string | null>(photoId ? (cache.get(photoId) ?? null) : null);

  useEffect(() => {
    if (!photoId) { setSrc(null); return; }
    const cached = cache.get(photoId);
    if (cached) { setSrc(cached); return; }
    const el = box.current;
    let alive = true;
    const go = () => { void fetchThumb(candidateId, photoId).then((u) => { if (alive) setSrc(u); }); };
    if (!el || typeof IntersectionObserver === "undefined") { go(); return () => { alive = false; }; }
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) { io.disconnect(); go(); } }, { rootMargin: "200px" });
    io.observe(el);
    return () => { alive = false; io.disconnect(); };
  }, [candidateId, photoId]);

  return (
    <span ref={box} className={cn("relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-brand-50 font-semibold text-navy-900", className)} data-testid="avatar" data-has-photo={src ? "true" : "false"}>
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element -- a private blob URL: next/image cannot optimise it
        <img src={src} alt="" className="size-full object-cover" loading="lazy" decoding="async" />
      ) : (
        <span aria-hidden>{initials(name)}</span>
      )}
    </span>
  );
}
