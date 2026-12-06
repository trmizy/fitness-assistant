/**
 * Đồng hồ có thể tiêm của quy trình V2.1 (hạn chót, SLA, rà soát tiền đang giữ, cửa sổ kháng cáo, lease). Production đọc giờ hệ thống; test ghim hoặc tua nó, nên không test nào phải ngủ 48 giờ.
 * Chỉ các module này đọc nó; phần còn lại của hệ thống vẫn dùng Date.now().
 */
let override: (() => Date) | null = null;
export const now = (): Date => (override ? override() : new Date());
/** TEST SEAM: pin the clock (pass nothing to restore the system clock). */
export function setClockForTests(fn?: () => Date): void {
  override = fn ?? null;
}
export const HOUR_MS = 3600_000;
export const DAY_MS = 24 * HOUR_MS;
