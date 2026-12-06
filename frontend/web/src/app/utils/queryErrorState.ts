/**
 * FE2-FIX group B - lỗi API phải hiển thị là lỗi (kèm nút thử lại), không bao giờ là "không có dữ liệu" / 0.
 * Mở rộng mẫu R1 (`listDataState`, dashboardDataState.ts) sang các trang Client/PT còn nuốt lỗi.
 * Helper thuần (không React) để test được bằng node:test.
 */
import { listDataState, type QueryLike } from "./dashboardDataState";

export interface ErrorQueryLike {
  isError: boolean;
  data: unknown;
  error?: unknown;
}

/** HTTP status của lỗi kiểu axios, nếu có. */
export function httpStatusOf(err: unknown): number | undefined {
  const status = (err as { response?: { status?: unknown } } | null | undefined)?.response?.status;
  return typeof status === "number" ? status : undefined;
}

/** Request lỗi và không có dữ liệu đã tải trước đó để tiếp tục hiển thị (dữ liệu cũ thắng một lần refetch lỗi). */
export function hasBlockingError(q: ErrorQueryLike): boolean {
  return q.isError && (q.data === undefined || q.data === null);
}

/** Query danh sách đang ở trạng thái lỗi (cùng quy tắc với `listDataState`: danh sách lỗi mà mặc định là [] vẫn là lỗi). */
export function listFailed(q: QueryLike): boolean {
  return listDataState(q) === "error";
}

/**
 * "Không có chu kỳ đang chạy" là câu trả lời bình thường: GET /training-cycles/active trả 404 với người chưa có chu kỳ nào.
 * Chỉ MỌI lỗi KHÁC (5xx, mạng, 403...) mới là trạng thái lỗi.
 */
export function activeCycleFailed(q: ErrorQueryLike): boolean {
  return hasBlockingError(q) && httpStatusOf(q.error) !== 404;
}

export const QUERY_ERROR_TEXT = {
  retry: "Thử lại",
  retrying: "Đang tải lại…",
  inbodyCycle: "Không tải được chu kỳ tập luyện hiện tại. Hãy thử lại.",
  cycleHistory: "Không tải được lịch sử chu kỳ. Hãy thử lại.",
  cycleProgress: "Không tải được tiến độ chu kỳ. Hãy thử lại.",
  nutritionDay: "Không tải được kế hoạch dinh dưỡng của ngày này. Hãy thử lại.",
  ptTerms: "Không kiểm tra được trạng thái Điều khoản dành cho Huấn luyện viên. Hãy thử lại.",
  ptContracts: "Không tải được danh sách hợp đồng. Hãy thử lại.",
  ptAlerts: "Không tải được cảnh báo học viên. Hãy thử lại.",
  ptSessionsToClose: "Không tải được danh sách buổi cần chốt. Hãy thử lại.",
} as const;
