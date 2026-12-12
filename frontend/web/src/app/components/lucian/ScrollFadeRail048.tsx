/* Lucian UX/UI Prompt #048 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#048 */
import { useCallback, useEffect, useRef, type ReactNode } from "react";
import { railEdges } from "./coachScrollMath";
import "./ScrollFadeRail048.css";

/** A horizontally scrolling row with no scrollbar and a fade on whichever end has more content (Lucian #048). */
export function ScrollFadeRail048({ children, className = "" }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);

  const update = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const { left, right } = railEdges(el.scrollLeft, el.scrollWidth, el.clientWidth);
    el.classList.toggle("has-l", left);
    el.classList.toggle("has-r", right);
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    update();
    el.addEventListener("scroll", update, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", update);
      ro?.disconnect();
    };
  }, [update]);

  return (
    <div ref={ref} className={`lx-rail ${className}`.trim()}>
      {children}
    </div>
  );
}
