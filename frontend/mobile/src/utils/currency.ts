/**
 * Định dạng tiền theo đúng một cách cho cả sản phẩm, port từ `utils/currency.ts` của web, gồm cả cách xử lý
 * khi thiếu giá: hiện "Liên hệ", không bao giờ hiện "0 ₫".
 *
 * `Intl.NumberFormat` có locale chạy được trên Hermes vì app build với `jsEngine: hermes` và bật Intl
 * (mặc định của expo), cùng API mà web dùng.
 */
export function formatVND(value?: number | null): string {
  if (value === null || value === undefined || Number.isNaN(value)) {
    return "Liên hệ";
  }
  return new Intl.NumberFormat("vi-VN", {
    style: "currency",
    currency: "VND",
    maximumFractionDigits: 0,
  }).format(value);
}
