/* Pure helpers for the Lucian #450 jump button and #048 chip rail (kept free of CSS imports so they can be unit-tested). */
/** The button shows once the reader is further than this from the latest message. */
export const JUMP_AWAY_PX = 160;

/** Reading progress 0..1 of a scroll container (1 = at the very end). Pure, so it can be unit-tested. */
export function readingProgress(scrollTop: number, scrollHeight: number, clientHeight: number): number {
  const range = scrollHeight - clientHeight;
  if (range <= 0) return 1;
  return Math.min(1, Math.max(0, scrollTop / range));
}

/** True when the reader has scrolled up far enough from the latest message to want the jump button. */
export function isAwayFromLatest(scrollTop: number, scrollHeight: number, clientHeight: number, threshold = JUMP_AWAY_PX): boolean {
  return scrollHeight - clientHeight - scrollTop > threshold;
}

/** Which ends of a horizontally scrolling row still have content beyond them. Pure, so it can be unit-tested. */
export function railEdges(scrollLeft: number, scrollWidth: number, clientWidth: number): { left: boolean; right: boolean } {
  const max = scrollWidth - clientWidth;
  return { left: scrollLeft > 1, right: max - scrollLeft > 1 };
}

