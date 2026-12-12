/* Lucian UX/UI Prompt #054 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#054 */
/* Lucian UX/UI Prompt #339 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#339 */
/* Lucian UX/UI Prompt #044 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#044 */

/**
 * Tokens + motion for the AI Coach PT recommendation cards (profile card #054, snap carousel #339,
 * accordion #044). Same convention as composerTheme.ts: Lucian's `--ux-*` tokens (the DARK column —
 * the app ships one dark theme) are mapped onto Gymini's palette, and the original's durations and
 * curves are transcribed, not re-tuned. Pure (no React).
 */
import { Easing } from "react-native-reanimated";

import { darkColors, designTokens } from "../../theme/colors";
import { withAlpha } from "./composerTheme";

export interface PtCardTokens {
  /** --ux-surface: the card. Sits one step darker than the chat bubble (panel) it lives in. */
  surface: string;
  /** --ux-surface-2: chips, day pills, accordion button. */
  surface2: string;
  /** --ux-ink / ink-2 / ink-3 */
  ink: string;
  ink2: string;
  ink3: string;
  /** --ux-line / --ux-line-2 */
  line: string;
  line2: string;
  /** --ux-page: glyph on an ink-filled disc (the open accordion's plus/minus). */
  page: string;
  /** --ux-accent / --ux-accent-soft / --ux-accent-2 */
  accent: string;
  accentSoft: string;
  accent2: string;
  /** --ux-warn (the "Dữ liệu demo" label) */
  warn: string;
  /** --ux-shadow-strong */
  shadowStrong: string;
}

/** `accent` is the workspace accent (useWorkspaceAccent()): primary → --ux-accent, chart2 → --ux-accent-2. */
export function ptCardTokens(accent: { primary: string; chart2: string }): PtCardTokens {
  const c = darkColors;
  return {
    surface: c.card,
    surface2: c.muted,
    ink: c.foreground,
    ink2: designTokens.mutedForeground,
    ink3: c.mutedForeground,
    line: withAlpha(c.foreground, 0.08),
    line2: withAlpha(c.foreground, 0.16),
    page: c.background,
    accent: accent.primary,
    accentSoft: withAlpha(accent.primary, 0.15),
    accent2: accent.chart2,
    warn: designTokens.warning,
    shadowStrong: "rgba(0,0,0,.72)",
  };
}

// --ux-ease / --ux-spring from Lucian's tokens.css.
const uxEase = Easing.bezier(0.2, 0.8, 0.2, 1);
const uxSpring = Easing.bezier(0.34, 1.45, 0.64, 1);

export const ptCardMotion = {
  /** #054 .u054-col: transform .6s var(--ux-spring). Only the digits that changed roll; here each rolls 0 → value on first appear. */
  odometer: { duration: 600, easing: uxSpring },
  /** Stagger between the digit columns of one number (the original rolls all columns at once; a 40ms step reads as one count). */
  odometerStagger: 40,
  /** Compatibility ring fill: --ux-ease. (The original has no ring; duration is the one ProgressRing uses, 1s → 900ms to match the odometer's visual weight.) */
  ring: { duration: 900, easing: uxEase },
  /** #339 .u339-pg i: width/transform .3s (the position indicator). */
  dot: { duration: 300, easing: uxEase },
  /** #044 .u044-body: grid-template-rows .5s var(--ux-ease) */
  accordionHeight: { duration: 500, easing: uxEase },
  /** #044 .u044-a: opacity .25s ease (delay .12s when opening); transform .45s var(--ux-spring), from translateY(-8px) */
  accordionFade: { duration: 250, easing: uxEase },
  accordionRise: { duration: 450, easing: uxSpring, from: -8 },
  accordionDelay: 120,
  /** #044 .u044-pm::before/::after: transform .5s var(--ux-spring); the second bar rotates 90 → 180 */
  accordionIcon: { duration: 500, easing: uxSpring },
  /** #044 .u044-it.open: translateY(-2px), transform .5s var(--ux-spring) */
  accordionLift: { duration: 500, easing: uxSpring, to: -2 },
} as const;

export { ptCardGeometry } from "./ptCardGeometry";
