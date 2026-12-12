"use client";
import { useEffect, useRef, useState } from "react";
import { cn } from "@globe-bridge/ui";

export type Section = { id: string; label: string };

/** A zero-height marker the bar scrolls to. It adds no space and moves nothing, so the panels keep their order and their place. */
export const SectionAnchor = ({ id }: { id: string }) => <div id={id} aria-hidden className="!m-0 h-0 scroll-mt-32" />;

/**
 * A bar that stays under the page header and jumps to a section of a long page. It only scrolls: nothing is hidden or moved, so every
 * panel stays where it was. The section you are reading is marked as you scroll.
 */
export function SectionBar({ label, sections }: { label: string; sections: Section[] }) {
  const [current, setCurrent] = useState(sections[0]?.id ?? "");
  // After a click, the clicked section stays marked until the person scrolls by hand: the last sections cannot reach the top of a short page.
  const picked = useRef<string | null>(null);
  useEffect(() => {
    let frame = 0;
    const free = () => { picked.current = null; };
    const update = () => {
      frame = 0;
      if (picked.current) { setCurrent(picked.current); return; }
      let here = sections[0]?.id ?? "";
      for (const s of sections) {
        const el = document.getElementById(s.id);
        if (el && el.getBoundingClientRect().top <= 140) here = s.id;
      }
      setCurrent(here);
    };
    const onScroll = () => { if (!frame) frame = window.requestAnimationFrame(update); };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    for (const ev of ["wheel", "touchmove", "keydown"]) window.addEventListener(ev, free, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      for (const ev of ["wheel", "touchmove", "keydown"]) window.removeEventListener(ev, free);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [sections]);

  return (
    <nav aria-label={label} className="gb-scroll sticky top-16 z-20 overflow-x-auto border-b border-slate-200 bg-white/95 backdrop-blur print:hidden" data-testid="section-bar">
      <ul className="flex min-w-max gap-1">
        {sections.map((s) => (
          <li key={s.id}>
            <a
              href={`#${s.id}`} aria-current={current === s.id ? "true" : undefined}
              onClick={(e) => { e.preventDefault(); picked.current = s.id; document.getElementById(s.id)?.scrollIntoView({ behavior: "smooth", block: "start" }); setCurrent(s.id); }}
              className={cn("inline-flex min-h-11 items-center border-b-2 px-3 text-sm font-medium", current === s.id ? "border-gold-500 text-navy-900" : "border-transparent text-slate-600 hover:text-navy-900")}
            >{s.label}</a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
