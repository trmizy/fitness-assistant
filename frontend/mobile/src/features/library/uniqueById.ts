/**
 * Drop repeated rows of one catalog page (same `id`), keeping the first. The app itself never merges pages — each
 * page is one request — so a doubled result seen on a phone (22/12, "squat" listed twice) can only come from the
 * API answering the same exercise twice; this keeps a doubled row from also producing duplicate React keys.
 */
export function uniqueById<T extends { id?: unknown }>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const id = r?.id == null ? null : String(r.id);
    if (id == null) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}
