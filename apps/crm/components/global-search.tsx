"use client";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { Search } from "lucide-react";
import { cn } from "@globe-bridge/ui";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n-context";
import type { CandidatePage } from "@/lib/candidates";

type Hit = { id: string; group: "pages" | "candidates"; label: string; hint?: string; href: string };

/**
 * Search from anywhere (Ctrl/Cmd + K, or the box in the top bar): the pages this person may open, and candidates by name or file
 * number. Candidates come from the same API call as the Candidates list, so the server's own scope applies: nobody finds a file here
 * that the list would not show them.
 */
export function GlobalSearch({ pages, canCandidates }: { pages: { href: string; label: string }[]; canCandidates: boolean }) {
  const { t } = useI18n();
  const router = useRouter();
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [found, setFound] = useState<Hit[]>([]);
  const [busy, setBusy] = useState(false);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const seq = useRef(0);

  const close = useCallback(() => { setOpen(false); setQ(""); setFound([]); setActive(0); triggerRef.current?.focus(); }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setOpen(true); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);

  // Candidates: wait for a pause in typing, and ignore an answer that a newer question has overtaken.
  useEffect(() => {
    const term = q.trim();
    if (!open || !canCandidates || term.length < 2) { setFound([]); setBusy(false); return; }
    const my = ++seq.current;
    setBusy(true);
    const timer = window.setTimeout(() => {
      api<CandidatePage>(`/api/v1/candidates?limit=6&q=${encodeURIComponent(term)}`)
        .then((r) => {
          if (my !== seq.current) return;
          setFound(r.items.map((c) => ({ id: `c-${c.id}`, group: "candidates", label: `${c.givenNames} ${c.familyName}`, hint: c.fileNo, href: `/candidates/${c.id}` })));
        })
        .catch(() => { if (my === seq.current) setFound([]); })
        .finally(() => { if (my === seq.current) setBusy(false); });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [q, open, canCandidates]);

  const pageHits = useMemo<Hit[]>(() => {
    const term = q.trim().toLowerCase();
    return pages.filter((p) => !term || p.label.toLowerCase().includes(term)).slice(0, 8).map((p) => ({ id: `p-${p.href}`, group: "pages", label: p.label, href: p.href }));
  }, [pages, q]);
  const hits = useMemo(() => [...found, ...pageHits], [found, pageHits]); // a person's name outranks a menu entry
  useEffect(() => { setActive(0); }, [q, found.length]);

  const go = (h: Hit) => { setOpen(false); setQ(""); setFound([]); router.push(h.href); };
  const onInputKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => (hits.length ? (i + 1) % hits.length : 0)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => (hits.length ? (i - 1 + hits.length) % hits.length : 0)); }
    else if (e.key === "Enter") { const h = hits[active]; if (h) { e.preventDefault(); go(h); } }
    else if (e.key === "Escape") { e.preventDefault(); close(); }
  };

  const listId = `${uid}-list`;
  const optId = (i: number) => `${uid}-opt-${i}`;
  const groupLabel = (g: Hit["group"]) => (g === "pages" ? t.gs.pages : t.gs.candidates);

  return (
    <>
      <button
        ref={triggerRef} type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-keyshortcuts="Control+K Meta+K"
        className="hidden min-h-11 w-full max-w-md items-center gap-2 rounded-md border border-slate-300 bg-white px-3 text-start text-sm text-slate-600 hover:border-navy-900 sm:flex"
      >
        <Search className="size-4 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{t.gs.placeholder}</span>
        <kbd className="hidden rounded border border-slate-300 px-1.5 py-0.5 font-mono text-xs text-slate-600 md:inline" aria-hidden>Ctrl K</kbd>
      </button>
      <button type="button" onClick={() => setOpen(true)} aria-label={t.gs.open} aria-haspopup="dialog" className="grid size-11 place-items-center rounded text-navy-900 hover:bg-brand-50 sm:hidden">
        <Search className="size-5" aria-hidden />
      </button>

      {open && createPortal(
        // In the page body, not in the header: the header's blur filter would otherwise confine a fixed overlay to the header's own box.
        <div className="fixed inset-0 z-[70] flex items-start justify-center bg-navy-950/50 p-4 pt-[10vh] print:hidden" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
          <div role="dialog" aria-modal="true" aria-label={t.gs.title} className="w-full max-w-xl overflow-hidden rounded-xl bg-white shadow-2xl">
            <div className="flex items-center gap-2 border-b border-slate-200 px-4">
              <Search className="size-5 shrink-0 text-slate-500" aria-hidden />
              <input
                ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onInputKey}
                role="combobox" aria-expanded={hits.length > 0} aria-controls={hits.length > 0 ? listId : undefined} aria-autocomplete="list" aria-activedescendant={hits[active] ? optId(active) : undefined}
                aria-label={t.gs.placeholder} placeholder={t.gs.placeholder} autoComplete="off" spellCheck={false} maxLength={100}
                // The focus ring is drawn inside the box: the dialog clips (overflow-hidden), so a ring outside would lose its top edge.
                style={{ outlineOffset: -3 }}
                className="min-h-14 w-full bg-transparent text-base text-slate-900 placeholder:text-slate-500"
              />
            </div>
            {hits.length > 0 ? (
              <div id={listId} role="listbox" aria-label={t.gs.title} className="max-h-[50vh] overflow-y-auto p-2">
                {(["candidates", "pages"] as const).map((g) => {
                  const rows = hits.map((h, i) => ({ h, i })).filter(({ h }) => h.group === g);
                  if (rows.length === 0) return null;
                  return (
                    <div key={g} role="group" aria-label={groupLabel(g)}>
                      <p aria-hidden className="px-3 pb-1 pt-2 text-xs font-semibold uppercase tracking-wide text-slate-600">{groupLabel(g)}</p>
                      {rows.map(({ h, i }) => (
                        <div
                          key={h.id} id={optId(i)} role="option" aria-selected={i === active} onMouseEnter={() => setActive(i)} onClick={() => go(h)}
                          className={cn("flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md px-3 text-sm", i === active ? "bg-brand-50 text-navy-900" : "text-slate-800")}
                        >
                          <span className="min-w-0 truncate">{h.label}</span>
                          {h.hint && <span className="ltr-iso shrink-0 font-mono text-xs text-slate-600">{h.hint}</span>}
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
            ) : !busy && <p className="px-3 py-6 text-center text-sm text-slate-600">{t.gs.none}</p>}
            <div className="flex items-center justify-between border-t border-slate-100 px-4 py-2 text-xs text-slate-600">
              <span aria-live="polite">{busy ? t.gs.searching : canCandidates && q.trim().length < 2 ? t.gs.typeMore : ""}</span>
              <span aria-hidden>↑ ↓ · Enter · Esc</span>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
