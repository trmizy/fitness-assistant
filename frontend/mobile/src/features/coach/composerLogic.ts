/* Lucian UX/UI Prompt #452 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#452 */

/**
 * Pure logic behind the AI Coach composer (a native port of Lucian #452 "AI prompt box"). No React,
 * no react-native — so it runs under `tsx --test` and is the part the unit tests pin down.
 */

// ── Textarea growth (the original: LH = 24, MAX = 4 * 24) ───────────────────────────────────────

export const LINE_HEIGHT = 24;
export const MAX_LINES = 4;
export const MAX_HEIGHT = LINE_HEIGHT * MAX_LINES;

/**
 * The box grows by whole lines: `contentHeight` (what the TextInput reports) is rounded up to a
 * line, never below one and never above four. Past four lines the field scrolls.
 */
export function composerHeight(contentHeight: number): { height: number; scrolls: boolean } {
  const raw = Number.isFinite(contentHeight) ? Math.max(0, contentHeight) : LINE_HEIGHT;
  // Content heights can carry sub-pixel noise (23.99 / 48.01): treat it as the line it belongs to.
  const lines = Math.min(MAX_LINES, Math.max(1, Math.ceil((raw - 0.5) / LINE_HEIGHT)));
  return { height: lines * LINE_HEIGHT, scrolls: raw > MAX_HEIGHT + 0.5 };
}

// ── Send button states ──────────────────────────────────────────────────────────────────────────

export const SEND_LABEL = "Gửi";
export const BUSY_LABEL = "Đang trả lời…";
export const DONE_ANNOUNCEMENT = "Đã trả lời xong";

export type SendState = {
  /** The running light + rounded square are showing. */
  generating: boolean;
  /** Pressing does nothing (busy, or nothing to send). */
  disabled: boolean;
  /** The grey "not ready" look; false while generating (the square stays ink-coloured). */
  dimmed: boolean;
  label: string;
};

/**
 * `busy` is the screen's real loading flag (a streamed answer in flight, or an image being
 * analysed); `canSubmit` is the screen's own rule for "there is something to send" and already
 * includes `!busy`. There is no stop: while busy the button is disabled.
 */
export function sendState(busy: boolean, canSubmit: boolean): SendState {
  if (busy) return { generating: true, disabled: true, dimmed: false, label: BUSY_LABEL };
  return { generating: false, disabled: !canSubmit, dimmed: !canSubmit, label: SEND_LABEL };
}

/** Peak scale of the "wake" bump (the original: .86 on text, .82 on send, .9 on done). */
export const BUMP = { wake: 0.86, start: 0.82, done: 0.9 } as const;

/** Which bump (if any) a state change earns; null = none. */
export function bumpFor(prev: { busy: boolean; canSubmit: boolean }, next: { busy: boolean; canSubmit: boolean }): number | null {
  if (!prev.busy && next.busy) return BUMP.start;
  if (prev.busy && !next.busy) return BUMP.done;
  if (!next.busy && !prev.canSubmit && next.canSubmit) return BUMP.wake;
  return null;
}

/** Announce "answer finished" only on the busy → idle edge. */
export function shouldAnnounceDone(prevBusy: boolean, busy: boolean): boolean {
  return prevBusy && !busy;
}

// ── Running light geometry (conic gradient approximated by dashed arcs) ─────────────────────────

/** Perimeter of a rounded rectangle (w × h, corner radius r). */
export function roundedRectPerimeter(w: number, h: number, r: number): number {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  return 2 * (w - 2 * rr) + 2 * (h - 2 * rr) + 2 * Math.PI * rr;
}

/**
 * The original gradient: `conic-gradient(from a, transparent 0 58%, accent-2 76%, accent 88%,
 * transparent 100%)`. Returns, for a position `t` (0..1) around the ring, the colour mix
 * (0 = accent-2, 1 = accent) and the alpha.
 */
export function lightAt(t: number): { mix: number; alpha: number } {
  if (t <= 0.58 || t >= 1) return { mix: 0, alpha: 0 };
  if (t < 0.76) return { mix: 0, alpha: (t - 0.58) / 0.18 };
  if (t < 0.88) return { mix: (t - 0.76) / 0.12, alpha: 1 };
  return { mix: 1, alpha: 1 - (t - 0.88) / 0.12 };
}

export const TAIL_START = 0.58;
export const TAIL_SEGMENTS = 12;

/** `TAIL_SEGMENTS` consecutive arcs covering 58%..100% of the ring, each with its mix + alpha. */
export function tailSegments(count: number = TAIL_SEGMENTS): { index: number; fromT: number; toT: number; mix: number; alpha: number }[] {
  const span = 1 - TAIL_START;
  return Array.from({ length: count }, (_, i) => {
    const fromT = TAIL_START + (span * i) / count;
    const toT = TAIL_START + (span * (i + 1)) / count;
    const { mix, alpha } = lightAt((fromT + toT) / 2);
    return { index: i, fromT, toT, mix, alpha };
  });
}

/** "#rrggbb" mixed with another by `k` (0..1), as "rgb(r,g,b)". Non-hex input falls back to `a`. */
export function mixHex(a: string, b: string, k: number): string {
  const pa = /^#([0-9a-f]{6})$/i.exec(a.trim());
  const pb = /^#([0-9a-f]{6})$/i.exec(b.trim());
  if (!pa || !pb) return a;
  const na = parseInt(pa[1], 16);
  const nb = parseInt(pb[1], 16);
  const ch = (shift: number) => Math.round(((na >> shift) & 255) * (1 - k) + ((nb >> shift) & 255) * k);
  return `rgb(${ch(16)},${ch(8)},${ch(0)})`;
}

// ── Message entrance: which bubbles are "new" (not part of a loaded thread) ─────────────────────

export type FreshTracker = { key: string | null; seen: Set<string> | null; fresh: Set<string> };

export const newFreshTracker = (): FreshTracker => ({ key: null, seen: null, fresh: new Set() });

/**
 * Mutates `t` (call it from a ref) and returns the ids that arrived AFTER the thread first showed
 * messages. The first non-empty batch of a thread — a saved thread loading, or the greeting — is
 * history and never animates; so does everything when the thread key changes (switching threads).
 * Idempotent for repeated calls with the same input, so render-phase use is StrictMode-safe.
 */
export function trackFreshMessages(t: FreshTracker, key: string, ids: string[]): Set<string> {
  if (t.key !== key) {
    t.key = key;
    t.seen = null;
    t.fresh = new Set();
  }
  if (ids.length === 0) return t.fresh;
  if (t.seen === null) {
    t.seen = new Set(ids);
    return t.fresh;
  }
  for (const id of ids) {
    if (!t.seen.has(id)) {
      t.seen.add(id);
      t.fresh.add(id);
    }
  }
  return t.fresh;
}
