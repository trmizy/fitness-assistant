/**
 * Đơn dịch vụ 1-1, phía khách: khi nào được bấm "Yêu cầu hoàn tiền / Khiếu nại" và lý do hợp lệ.
 * Bám đúng quy tắc server (ai-service personalized-service.service.ts#requestRefund / cancelOrder):
 * chưa tới giai đoạn PT làm việc thì dùng "Huỷ đơn"; đã hoàn tất / đã huỷ / đã hoàn tiền thì không còn gì để hoàn;
 * đã có yêu cầu đang chờ (REFUND_REQUESTED) hoặc khiếu nại (DISPUTED) thì không gửi lại.
 */

export const REFUND_REASON_MIN = 10;
export const REFUND_REASON_MAX = 2000;

/** Trạng thái chưa tới giai đoạn hoàn tiền (dùng "Huỷ đơn") hoặc đã kết thúc. */
const NO_REFUND_BUTTON_STATUSES = new Set([
  "PENDING_PAYMENT", "PURCHASED", "INTAKE_PENDING", "INTAKE_SUBMITTED", "CANCELLED", "REFUNDED", "COMPLETED",
]);

/** Trạng thái đã gửi yêu cầu: hiện thông báo thay cho nút. */
export const REFUND_ALREADY_SENT_STATUSES = new Set(["REFUND_REQUESTED", "DISPUTED"]);

export function canRequestRefund(status: string): boolean {
  return !NO_REFUND_BUTTON_STATUSES.has(status) && !REFUND_ALREADY_SENT_STATUSES.has(status);
}

/** Thông báo lỗi tiếng Việt, hoặc null nếu lý do hợp lệ. */
export function refundReasonError(reason: string): string | null {
  const t = reason.trim();
  if (t.length < REFUND_REASON_MIN) return `Vui lòng nhập lý do (tối thiểu ${REFUND_REASON_MIN} ký tự) để người xử lý hiểu vấn đề.`;
  if (t.length > REFUND_REASON_MAX) return `Lý do tối đa ${REFUND_REASON_MAX} ký tự.`;
  return null;
}
