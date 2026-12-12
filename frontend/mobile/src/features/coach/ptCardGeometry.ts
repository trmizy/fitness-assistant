/* Lucian UX/UI Prompt #339 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#339 */
/* Lucian UX/UI Prompt #054 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#054 */

/** Pure (no react-native import) so the carousel maths can run under node:test. */
/** Geometry (px). Card/carousel numbers follow #339 (gap 12, peeking next card); the rest follows #054, scaled to a chat bubble. */
export const ptCardGeometry = {
  gap: 12,
  /** Card width as a share of the carousel viewport: the remainder is the next card peeking in. */
  cardRatio: 0.86,
  radius: 24,
  coverHeight: 52,
  avatar: 52,
  avatarRing: 3,
  ringSize: 56,
  ringStroke: 5,
  statFont: 15,
  /** #044 header row min-height 58, radius 20 → scaled for a nested section. */
  accordionMinHeight: 44,
  accordionIcon: 26,
  dotSize: 6,
  dotActiveWidth: 18,
} as const;
