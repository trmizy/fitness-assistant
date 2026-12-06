/**
 * "Quay lại chỗ tôi đang đứng" sau checkout cổng thanh toán: vd client mua gói phòng gym từ bên trong yêu cầu hợp đồng PT,
 * thanh toán xong phải về đúng bước yêu cầu của PT đó (cùng gói, cùng chi nhánh), không phải danh sách gói tập.
 * Các hàm thuần (phần lưu trữ là paymentReturnStore.ts). Bản tương ứng trên web: web/src/app/utils/paymentReturn.ts.
 *
 * Chỉ nhận đường dẫn client nội bộ, cả khi ghi xuống LẪN khi đọc lại, nên giá trị bị làm giả không thể thành
 * open redirect. Đây chỉ là điều hướng: thanh toán có thành công hay không vẫn do kết quả sync của server quyết định.
 */

export const PAYMENT_RETURN_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_PATH_LENGTH = 500;

export interface PaymentReturnRecord {
  transactionId: string;
  userId: string;
  path: string;
  at: number;
}

/** Đường dẫn client trong app ("/client/..."), hoặc null. Từ chối URL tuyệt đối, "//host", dấu gạch ngược và ký tự điều khiển. */
export function sanitizeReturnTo(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const path = raw.trim();
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) return null;
  if (!path.startsWith("/client/") || path.startsWith("//")) return null;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return null;
  }
  return path;
}

/** Màn của huấn luyện viên được mở lại kèm gói (và chi nhánh) client đang yêu cầu. */
export function buildPtRequestReturnPath(args: { ptUserId: string; packageId: string; gymId?: string | null }): string {
  const q = [`packageId=${encodeURIComponent(args.packageId)}`];
  if (args.gymId) q.push(`gymId=${encodeURIComponent(args.gymId)}`);
  return `/client/services/pt/${encodeURIComponent(args.ptUserId)}?${q.join("&")}`;
}

/** Đường dẫn của bản ghi đã lưu, nếu nó thuộc đúng user và giao dịch này, còn hạn và vẫn là đường dẫn an toàn. */
export function resumablePaymentReturn(
  raw: string | null,
  transactionId: string | null | undefined,
  userId: string | null | undefined,
  now: number,
): string | null {
  if (!raw || !transactionId || !userId) return null;
  try {
    const rec = JSON.parse(raw) as Partial<PaymentReturnRecord>;
    if (rec.transactionId !== transactionId || rec.userId !== userId) return null;
    if (typeof rec.at !== "number" || now - rec.at > PAYMENT_RETURN_TTL_MS || rec.at > now + 60_000) return null;
    return sanitizeReturnTo(rec.path);
  } catch {
    return null;
  }
}
