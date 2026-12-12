/* Lucian UX/UI Prompt #339 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#339 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { clamp, easeOutCubic, glideDuration, indexAt, rubberBand, snapTarget, xForIndex } from "./ptCarouselMath";
import "./PtCarousel339.css";

export interface PtCarouselItem {
  key: string;
  /** Accessible name of the slide, e.g. "Gợi ý 1/3: Nguyễn A". */
  label: string;
  node: ReactNode;
}

const DRAG_THRESHOLD = 5;
const reduced = (): boolean => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Drag-and-snap card row (Lucian #339): the row follows the pointer, a fling glides on to the nearest card, the next card peeks in
 * on the right, arrows step one card, and the position shows as dots. Script ported to a React effect with the same maths
 * (ptCarouselMath.ts) and a rAF cleanup on unmount. Adaptations: card width/step are measured (the source is a fixed 340px box),
 * the header carries a "n/N" counter instead of a title, the source's progress bar is dots, each card is a focusable group
 * (arrow keys move between cards and focus follows), drag only starts after 5px so links/buttons inside the cards still click,
 * and a focus that lands on an off-screen card glides to it (the source's overflow:hidden would otherwise let the browser scroll it).
 */
export function PtCarousel339({ items, label }: { items: PtCarouselItem[]; label: string }) {
  const trRef = useRef<HTMLDivElement>(null);
  const rwRef = useRef<HTMLDivElement>(null);
  const xRef = useRef(0);
  const idxRef = useRef(0);
  const metrics = useRef({ step: 1, maxX: 0 });
  const twRef = useRef(0);
  const dragRef = useRef<{ id: number; sx: number; x0: number; k: number; active: boolean; h: Array<[number, number]> } | null>(null);
  const didDragRef = useRef(false);
  const [index, setIndex] = useState(0);
  const [atStart, setAtStart] = useState(true);
  const [atEnd, setAtEnd] = useState(items.length < 2);
  const count = items.length;

  const paint = useCallback(() => {
    const rw = rwRef.current;
    if (!rw) return;
    const x = xRef.current;
    const { step, maxX } = metrics.current;
    rw.style.transform = `translateX(${(-x).toFixed(1)}px)`;
    const i = indexAt(x, step, count, maxX);
    idxRef.current = i;
    setIndex(i);
    setAtStart(x <= 1);
    setAtEnd(x >= maxX - 1);
  }, [count]);

  const measure = useCallback(() => {
    const tr = trRef.current, rw = rwRef.current;
    if (!tr || !rw || !rw.children.length) return;
    const cards = rw.children as HTMLCollectionOf<HTMLElement>;
    const last = cards[cards.length - 1];
    metrics.current = {
      step: cards.length > 1 ? cards[1].offsetLeft - cards[0].offsetLeft : tr.clientWidth,
      maxX: Math.max(0, last.offsetLeft + last.offsetWidth + cards[0].offsetLeft - tr.clientWidth),
    };
  }, []);

  const glide = useCallback((target: number) => {
    const to = clamp(target, 0, metrics.current.maxX);
    cancelAnimationFrame(twRef.current);
    if (reduced()) { xRef.current = to; paint(); return; }
    const from = xRef.current, t0 = performance.now(), d = glideDuration(from, to);
    const frame = (now: number) => {
      const k = Math.min(1, (now - t0) / d);
      xRef.current = from + (to - from) * easeOutCubic(k);
      paint();
      if (k < 1) twRef.current = requestAnimationFrame(frame);
    };
    frame(t0);
  }, [paint]);

  const goTo = useCallback((i: number) => glide(xForIndex(clamp(i, 0, count - 1), metrics.current.step, metrics.current.maxX)), [glide, count]);
  const stepBy = useCallback((dir: 1 | -1) => glide(Math.round(xRef.current / metrics.current.step) * metrics.current.step + dir * metrics.current.step), [glide]);

  useEffect(() => {
    const tr = trRef.current, rw = rwRef.current;
    if (!tr || !rw) return;
    const relayout = () => {
      measure();
      xRef.current = xForIndex(idxRef.current, metrics.current.step, metrics.current.maxX);
      paint();
    };
    relayout();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(relayout) : null;
    ro?.observe(tr);
    // a focused off-screen card must not scroll the clipped track natively: keep scrollLeft at 0, the transform does the moving
    const onScroll = () => { if (tr.scrollLeft !== 0) tr.scrollLeft = 0; };
    tr.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(twRef.current);
      ro?.disconnect();
      tr.removeEventListener("scroll", onScroll);
    };
  }, [measure, paint, count]);

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    cancelAnimationFrame(twRef.current);
    didDragRef.current = false;
    const tr = trRef.current!;
    dragRef.current = { id: e.pointerId, sx: e.clientX, x0: xRef.current, k: tr.offsetWidth / (tr.getBoundingClientRect().width || 1), active: false, h: [[performance.now(), e.clientX]] };
  }
  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const d = dragRef.current, tr = trRef.current;
    if (!d || !tr || e.pointerId !== d.id) return;
    if (!d.active) {
      if (Math.abs(e.clientX - d.sx) < DRAG_THRESHOLD) return;
      d.active = true; didDragRef.current = true;
      tr.classList.add("is-drag");
      try { tr.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
    }
    xRef.current = rubberBand(d.x0 + (d.sx - e.clientX) * d.k, metrics.current.maxX);
    paint();
    d.h.push([performance.now(), e.clientX]);
    if (d.h.length > 6) d.h.shift();
  }
  function onPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.id) return;
    dragRef.current = null;
    trRef.current?.classList.remove("is-drag");
    if (!d.active) return;
    const a = d.h[0], b = d.h[d.h.length - 1], dt = (b[0] - a[0]) / 1000;
    const v = dt > 0.01 ? -(b[1] - a[1]) * d.k / dt : 0;
    glide(snapTarget(xRef.current, v, metrics.current.step, metrics.current.maxX));
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const key = e.key;
    if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
    const t = e.target as HTMLElement;
    if (t.closest("input,textarea,select")) return;
    const slide = t.closest<HTMLElement>(".lx-ptc-slide");
    const cur = slide ? Number(slide.dataset.i) : idxRef.current;
    const next = key === "ArrowRight" ? cur + 1 : key === "ArrowLeft" ? cur - 1 : key === "Home" ? 0 : count - 1;
    e.preventDefault();
    const to = clamp(next, 0, count - 1);
    goTo(to);
    rwRef.current?.querySelector<HTMLElement>(`.lx-ptc-slide[data-i="${to}"]`)?.focus({ preventScroll: true });
  }

  function onSlideFocus(i: number, slide: HTMLElement) {
    // focus reaching a card that is not fully in view (keyboard Tab, or a click on the peeking card) brings it into view
    const x = xRef.current, view = trRef.current?.clientWidth ?? 0;
    if (slide.offsetLeft < x - 1 || slide.offsetLeft + slide.offsetWidth > x + view + 1) goTo(i);
  }

  const single = count < 2;
  return (
    <div className={`lx-ptc${single ? " is-single" : ""}`} role="region" aria-roledescription="carousel" aria-label={label}>
      {!single && (
        <div className="lx-ptc-hd">
          <span className="lx-ptc-count" aria-live="polite">{`PT gợi ý ${index + 1}/${count}`}</span>
          <button type="button" className="lx-ptc-nav" aria-label="Thẻ trước" disabled={atStart} onClick={() => stepBy(-1)}>
            <svg viewBox="0 0 14 14" aria-hidden="true"><path d="M9 2.5L4.5 7 9 11.5" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
          <button type="button" className="lx-ptc-nav" aria-label="Thẻ sau" disabled={atEnd} onClick={() => stepBy(1)}>
            <svg viewBox="0 0 14 14" aria-hidden="true"><path d="M5 2.5L9.5 7 5 11.5" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
        </div>
      )}
      <div
        ref={trRef}
        className="lx-ptc-tr"
        onPointerDown={single ? undefined : onPointerDown}
        onPointerMove={single ? undefined : onPointerMove}
        onPointerUp={single ? undefined : onPointerUp}
        onPointerCancel={single ? undefined : onPointerUp}
        onClickCapture={e => { if (didDragRef.current) { e.preventDefault(); e.stopPropagation(); didDragRef.current = false; } }}
        onDragStart={e => e.preventDefault()}
        onKeyDown={single ? undefined : onKeyDown}
      >
        <div ref={rwRef} className="lx-ptc-rw">
          {items.map((it, i) => (
            <div key={it.key} className="lx-ptc-slide" data-i={i} role="group" aria-roledescription="thẻ" aria-label={it.label} tabIndex={single ? undefined : 0} onFocus={single ? undefined : e => onSlideFocus(i, e.currentTarget)}>
              {it.node}
            </div>
          ))}
        </div>
      </div>
      {!single && (
        <div className="lx-ptc-dots">
          {items.map((it, i) => (
            <button key={it.key} type="button" className={i === index ? "is-on" : ""} aria-label={`Đến thẻ ${i + 1}`} aria-current={i === index ? "true" : undefined} onClick={() => goTo(i)}><i /></button>
          ))}
        </div>
      )}
    </div>
  );
}
