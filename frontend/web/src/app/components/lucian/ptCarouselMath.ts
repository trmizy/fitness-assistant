/* Lucian UX/UI Prompt #339 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#339 */
/**
 * Pure maths of the drag-and-snap carousel, lifted from #339's script (same constants): rubber-band past the ends at 1/3,
 * fling target = x + velocity * 0.28 snapped to the nearest card, velocity clamped to +-1800 px/s, glide duration
 * min(650, 260 + distance * 0.9) ms with a cubic ease-out.
 */

export const FLING_FACTOR = 0.28;
export const MAX_VELOCITY = 1800;

export const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** Position while the pointer is dragging: free inside [0, maxX], one third of the overshoot outside it. */
export function rubberBand(x: number, maxX: number): number {
  if (x < 0) return x / 3;
  if (x > maxX) return maxX + (x - maxX) / 3;
  return x;
}

/** Where a released drag lands: the nearest card start after adding the fling, kept inside the track. */
export function snapTarget(x: number, velocity: number, step: number, maxX: number): number {
  if (step <= 0) return 0;
  const v = clamp(velocity, -MAX_VELOCITY, MAX_VELOCITY);
  return clamp(Math.round((x + v * FLING_FACTOR) / step) * step, 0, maxX);
}

/** Card index the track is currently showing. At the far end it is the last card, even when the row is too short for that card to reach x = (count - 1) * step. */
export function indexAt(x: number, step: number, count: number, maxX = Infinity): number {
  if (count <= 0 || step <= 0) return 0;
  if (maxX > 0 && x >= maxX - 1) return count - 1;
  return clamp(Math.round(x / step), 0, count - 1);
}

/** x of the card at `index`, kept inside the track (the last card can stop short when the row is shorter than the viewport). */
export function xForIndex(index: number, step: number, maxX: number): number {
  return clamp(index * step, 0, maxX);
}

export const glideDuration = (from: number, to: number): number => Math.min(650, 260 + Math.abs(to - from) * 0.9);

export const easeOutCubic = (k: number): number => 1 - Math.pow(1 - k, 3);
