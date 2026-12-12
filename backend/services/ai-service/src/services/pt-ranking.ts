/** Single ranking comparator for PT candidates shown to the client: full day-coverage PTs first, then compatibility score desc, then id.
 * Candidates without `dayCoverage` count as non-full. (user-service already orders this way; ai-service must not undo it.) */
export const hasFullDayCoverage = (pt: { dayCoverage?: { matched: number; requested: number } }): boolean =>
  !!pt.dayCoverage && pt.dayCoverage.matched >= pt.dayCoverage.requested;

export function comparePtRank(
  a: { pt: { id: string; dayCoverage?: { matched: number; requested: number } }; compatibility: { total: number } },
  b: { pt: { id: string; dayCoverage?: { matched: number; requested: number } }; compatibility: { total: number } },
): number {
  return Number(hasFullDayCoverage(b.pt)) - Number(hasFullDayCoverage(a.pt))
    || b.compatibility.total - a.compatibility.total || a.pt.id.localeCompare(b.pt.id);
}
