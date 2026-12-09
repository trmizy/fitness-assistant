/* Lucian UX/UI Prompt #262 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#262 */

/**
 * Maps Lucian's `--ux-*` theme tokens onto Gymini's own palette (src/theme/palette.js), so the branch
 * map WebView and the native list below it read the same colours as the rest of the app. Pure (no React).
 *
 * The app ships ONE dark theme: every NativeWind colour class resolves to `darkColors`, and nothing
 * reads the OS colour scheme. The WebView therefore uses `APP_SCHEME` ("dark") so it always matches the
 * native rows beside it; `mapTokens` still knows the light palette for the day the app grows a switch.
 */
import { darkColors, lightColors, designTokens } from "../../theme/colors";

export type UxScheme = "dark" | "light";

/** What the app renders today (see the note above). */
export const APP_SCHEME: UxScheme = "dark";

export interface UxTokens {
  /** --ux-surface: card / bubble background. */
  surface: string;
  /** --ux-surface-2: map backdrop, selected list row, number badge. */
  surface2: string;
  /** --ux-ink: primary text, directions button. */
  ink: string;
  /** --ux-ink-2: secondary text, default pin. */
  ink2: string;
  /** --ux-ink-3: muted text, "closed" pins and badges. */
  ink3: string;
  /** --ux-line: hairlines. */
  line: string;
  /** --ux-accent: the selected pin / badge (the workspace accent). */
  accent: string;
  /** --ux-accent-ink: text on the accent. */
  accentInk: string;
  /** --ux-shadow-strong: bubble shadow. */
  shadowStrong: string;
  /** "Open now" green (the original uses #059669 light / #4ADE9F dark). */
  open: string;
  /** The blue "you are here" dot and its ring (same in both themes in the original). */
  me: string;
  meRing: string;
}

export const ME_DOT = { color: "#2563EB", ring: "#ffffff" } as const;

export function mapTokens(
  scheme: UxScheme,
  accent: { primary: string; onPrimary: string },
): UxTokens {
  const dark = scheme === "dark";
  const c = dark ? darkColors : lightColors;
  return {
    surface: c.card,
    surface2: c.muted,
    ink: c.foreground,
    // The design's #a1a1aa is the dark "muted text"; light has its own mutedText.
    ink2: dark ? designTokens.mutedForeground : lightColors.mutedText,
    ink3: c.mutedForeground,
    line: c.border,
    accent: accent.primary,
    accentInk: accent.onPrimary,
    shadowStrong: dark ? "rgba(0,0,0,.72)" : "rgba(40,30,80,.3)",
    open: c.primary,
    me: ME_DOT.color,
    meRing: ME_DOT.ring,
  };
}

/** "#22c55e", .16 → "rgba(34,197,94,0.16)". Non-hex input is returned unchanged. */
export function withAlpha(hex: string, alpha: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

/** The `:root` block the WebView needs: the Lucian token names, resolved for this scheme. */
export function tokensCss(t: UxTokens): string {
  return `:root{--ux-surface:${t.surface};--ux-surface-2:${t.surface2};--ux-ink:${t.ink};--ux-ink-2:${t.ink2};--ux-ink-3:${t.ink3};--ux-line:${t.line};--ux-accent:${t.accent};--ux-accent-ink:${t.accentInk};--ux-shadow-strong:${t.shadowStrong};--ux-open:${t.open};--ux-me:${t.me};--ux-me-ring:${t.meRing}}`;
}
