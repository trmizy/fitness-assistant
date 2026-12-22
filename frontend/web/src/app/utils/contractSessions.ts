/**
 * Hiển thị số buổi / khoảng ngày của hợp đồng.
 * Hợp đồng sinh từ đơn dịch vụ 1-1 (source MARKETPLACE) có totalSessions = 0 và không có ngày kết thúc:
 * hiện "Buổi 0/0" và "–" sẽ như lỗi dữ liệu, nên gọi đúng tên "Dịch vụ 1-1, không tính theo buổi".
 */
export interface SessionCounts {
  usedSessions?: number | null;
  compensatedSessions?: number | null;
  totalSessions?: number | null;
}

export function isSessionless(c: SessionCounts): boolean {
  return !c.totalSessions || c.totalSessions <= 0;
}

/** "3/10" cho gói theo buổi; "Không tính theo buổi" cho hợp đồng không có số buổi. */
export function sessionsLabel(c: SessionCounts): string {
  if (isSessionless(c)) return "Không tính theo buổi";
  return `${(c.usedSessions ?? 0) + (c.compensatedSessions ?? 0)}/${c.totalSessions}`;
}

/** Tỷ lệ buổi đã dùng 0..100; hợp đồng không tính theo buổi luôn 0 (không chia cho 0). */
export function sessionsPercent(c: SessionCounts): number {
  if (isSessionless(c)) return 0;
  return Math.min(100, Math.round((((c.usedSessions ?? 0) + (c.compensatedSessions ?? 0)) / c.totalSessions!) * 100));
}

/**
 * Khoảng ngày của hợp đồng. Chưa có ngày bắt đầu (chờ thanh toán) thì nói thẳng thay vì "— – —";
 * có bắt đầu mà chưa có kết thúc thì "Từ ...".
 */
export function contractDateRange(
  startDate: string | null | undefined,
  endDate: string | null | undefined,
  fmt: (d: string) => string,
): string {
  if (!startDate && !endDate) return "Bắt đầu sau khi thanh toán";
  if (startDate && !endDate) return `Từ ${fmt(startDate)}`;
  if (!startDate && endDate) return `Đến ${fmt(endDate)}`;
  return `${fmt(startDate!)} – ${fmt(endDate!)}`;
}
