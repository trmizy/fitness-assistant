/* Lucian UX/UI Prompt #452 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#452 */

/**
 * Maps Lucian's `--ux-*` tokens (what the AI prompt box reads) onto Gymini's palette
 * (src/theme/palette.js), plus the original's motion constants, so the composer holds no one-off
 * colours. Pure (no React). Same convention as src/features/services/branchMapTheme.ts: the app ships
 * ONE dark theme, so the dark column of Lucian's tokens is the one that maps.
 */
import { Easing } from "react-native-reanimated";

import { darkColors, designTokens } from "../../theme/colors";

export interface ComposerTokens {
  /** --ux-surface-2 (dark: the box fills with surface-2). */
  box: string;
  /** --ux-line-2: the 1px ring round the box and the "+" circle. */
  line2: string;
  /** focus-within ring: ink at 30%. */
  lineFocus: string;
  /** --ux-ink: typed text, the send button fill. */
  ink: string;
  /** --ux-ink-2: the "+" glyph. */
  ink2: string;
  /** --ux-ink-3: the disabled send glyph. */
  ink3: string;
  /** Placeholder: kept on the field's existing colour (inputPlaceholderColor) for contrast. */
  placeholder: string;
  /** --ux-surface-3: the disabled send fill. */
  surface3: string;
  /** Glyph on the ink-filled send button (dark: --ux-page). */
  onInk: string;
  /** --ux-shadow-strong / --ux-shadow: the two drop shadows under the box. */
  shadowStrong: string;
  shadow: string;
  /** Running light: --ux-accent-2 → --ux-accent. */
  accent2: string;
  accent: string;
}

/** "#rrggbb", .3 → "rgba(r,g,b,0.3)". Non-hex input is returned unchanged. */
export function withAlpha(hex: string, alpha: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

/** `accent` is the workspace accent (useWorkspaceAccent()): primary → --ux-accent, chart2 → --ux-accent-2. */
export function composerTokens(accent: { primary: string; chart2: string }): ComposerTokens {
  const c = darkColors;
  return {
    box: c.muted,
    line2: withAlpha(c.foreground, 0.16),
    lineFocus: withAlpha(c.foreground, 0.3),
    ink: c.foreground,
    ink2: designTokens.mutedForeground,
    ink3: c.mutedForeground,
    placeholder: designTokens.mutedForeground,
    surface3: c.border,
    onInk: c.background,
    shadowStrong: "rgba(0,0,0,.72)",
    shadow: "rgba(0,0,0,.45)",
    accent2: accent.chart2,
    accent: accent.primary,
  };
}

// ── Motion, transcribed from the original's CSS/JS ───────────────────────────────────────────────

export const composerMotion = {
  /** .u452-ta height transition: .34s cubic-bezier(.3,1.25,.5,1) */
  grow: { duration: 340, easing: Easing.bezier(0.3, 1.25, 0.5, 1) },
  /** .u452-fly: 420ms cubic-bezier(.3,.6,.3,1); translateY -22px, scale .97, opacity 1 → 0 */
  fly: { duration: 420, easing: Easing.bezier(0.3, 0.6, 0.3, 1), rise: -22, scaleTo: 0.97 },
  /** bump(): 460ms ease-out; keyframes 1 → k @ .35 → 1.06 @ .7 → 1. CSS ease-out = cubic-bezier(0,0,.58,1). */
  bump: { duration: 460, easing: Easing.bezier(0, 0, 0.58, 1) },
  /** .u452-glow: opacity .45s var(--ux-ease); spin 2.4s linear infinite */
  glowFade: { duration: 450, easing: Easing.bezier(0.2, 0.8, 0.2, 1) },
  glowSpin: { duration: 2400, easing: Easing.linear },
  /** .u452-send svg / .u452-sq: transform .5s cubic-bezier(.34,1.6,.5,1), opacity .22s var(--ux-ease) */
  morph: { duration: 500, easing: Easing.bezier(0.34, 1.6, 0.5, 1) },
  morphFade: { duration: 220, easing: Easing.bezier(0.2, 0.8, 0.2, 1) },
  /** press: .1s in, released with transform .45s var(--ux-spring) = cubic-bezier(.34,1.45,.64,1) */
  pressIn: { duration: 100, easing: Easing.out(Easing.quad) },
  pressOut: { duration: 450, easing: Easing.bezier(0.34, 1.45, 0.64, 1) },
  /** Entrance of a newly appended message bubble (task brief: rise 6-8px + fade ~300ms, --ux-ease). */
  enter: { duration: 300, easing: Easing.bezier(0.2, 0.8, 0.2, 1), rise: 8 },
} as const;

/** Geometry of the original (px). */
export const composerGeometry = {
  radius: 24,
  padding: { top: 15, right: 11, bottom: 10, left: 17 },
  /** textarea padding-right */
  inputPadRight: 6,
  buttonSize: 34,
  barGap: 4,
  barMarginTop: 13,
  barMarginLeft: -6,
  glowInset: 1,
  glowStroke: 1.5,
  fontSize: 15,
} as const;
