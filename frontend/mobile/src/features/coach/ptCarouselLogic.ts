/* Lucian UX/UI Prompt #339 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#339 */

/**
 * The arithmetic of the snap carousel (#339: STEP = card + gap, maxX = content - viewport, the
 * nearest card wins). Pure, so the snapping rules can be tested without a scroll view.
 */
import { ptCardGeometry } from "./ptCardGeometry";

export interface CarouselLayout {
  cardWidth: number;
  gap: number;
  step: number;
  contentWidth: number;
  maxX: number;
  /** Scroll offset each card snaps to; the last ones are clamped to maxX and de-duplicated. */
  offsets: number[];
}

export function carouselLayout(viewport: number, count: number): CarouselLayout {
  const gap = ptCardGeometry.gap;
  // One card has nothing to peek: it takes the whole width.
  const cardWidth = count <= 1 ? viewport : Math.round(viewport * ptCardGeometry.cardRatio);
  const step = cardWidth + gap;
  const contentWidth = Math.max(0, count * cardWidth + (count - 1) * gap);
  const maxX = Math.max(0, contentWidth - viewport);
  const offsets: number[] = [];
  for (let i = 0; i < count; i++) {
    const o = Math.min(i * step, maxX);
    if (offsets[offsets.length - 1] !== o) offsets.push(o);
  }
  return { cardWidth, gap, step, contentWidth, maxX, offsets };
}

/** Index of the card the scroll offset `x` is closest to. */
export function nearestIndex(x: number, offsets: number[]): number {
  let best = 0;
  for (let i = 1; i < offsets.length; i++) {
    if (Math.abs(offsets[i] - x) < Math.abs(offsets[best] - x)) best = i;
  }
  return best;
}

/** How many cards (from the first) have shown at least `minVisible` px by now — the ones that may start their appear animations. */
export function revealedCount(x: number, viewport: number, step: number, count: number, minVisible = 40): number {
  if (count <= 0) return 0;
  return Math.min(count, Math.max(1, Math.floor((x + viewport - minVisible) / step) + 1));
}
