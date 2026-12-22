/** Whole number with Vietnamese digit grouping ("2.000"). The app writes kcal/amounts one way everywhere (vi-VN). */
export function formatInt(n: number | string | null | undefined, fallback = "—"): string {
  const v = Number(n);
  return n == null || n === "" || !Number.isFinite(v) ? fallback : Math.round(v).toLocaleString("vi-VN");
}

/** "2.000 kcal" */
export function formatKcalText(n: number | string | null | undefined, fallback = "—"): string {
  return `${formatInt(n, fallback)} kcal`;
}
