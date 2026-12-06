import { Preferences } from "../../services/storage";

/**
 * Phase 14.1: còn nguyên khi app bị kill lúc tab cổng thanh toán đang mở.
 *
 * Đã gặp thật trên emulator 4 GB: mở VNPay trong Custom Tab khiến bộ giết process khi thiếu RAM của Android
 * thu hồi app (bản dev, ~960 MB); khi cổng redirect về, app cold start và dev client làm rơi deep link, nên
 * người trả tiền rơi vào dashboard với một giao dịch đã PAID mà không có thông báo nào. Bản release giữ được
 * link, nhưng link vẫn không phải thứ nên dựa vào: người trả tiền cũng có thể chỉ đóng tab rồi mở app từ launcher.
 *
 * Nên mã giao dịch được ghi xuống trước khi mở tab và đọc lại đúng một lần ở lần khởi động kế tiếp: màn kết quả
 * khi đó hỏi server, như thể link đã tới. Bản ghi gắn với user đã bắt đầu (tài khoản khác đăng nhập trên máy này
 * không bao giờ thấy nó) và hết hạn cùng cửa sổ checkout của cổng.
 */
const KEY = "payments.pendingCheckout";
/** Trang của VNPay tự hết hạn sau 15 phút; cộng thêm chút dư cho lượt đi về. */
export const PENDING_CHECKOUT_TTL_MS = 30 * 60 * 1000;

export interface PendingCheckout {
  transactionId: string;
  userId: string;
  startedAt: number;
}

/** Bản ghi đã lưu có còn nên đưa user này về màn kết quả hay không. */
export function resumableTransaction(
  raw: string | null,
  userId: string | null | undefined,
  now: number,
): string | null {
  if (!raw || !userId) return null;
  try {
    const record = JSON.parse(raw) as Partial<PendingCheckout>;
    if (typeof record.transactionId !== "string" || !record.transactionId) return null;
    if (record.userId !== userId) return null;
    if (typeof record.startedAt !== "number" || now - record.startedAt > PENDING_CHECKOUT_TTL_MS) return null;
    if (record.startedAt > now + 60_000) return null; // đồng hồ bị lùi, không tin được
    return record.transactionId;
  } catch {
    return null;
  }
}

export async function rememberPendingCheckout(transactionId: string, userId: string): Promise<void> {
  const record: PendingCheckout = { transactionId, userId, startedAt: Date.now() };
  await Preferences.set({ key: KEY, value: JSON.stringify(record) });
}

export async function clearPendingCheckout(): Promise<void> {
  await Preferences.remove({ key: KEY });
}

/** Đọc và xoá trong một lần: checkout được tiếp tục chỉ hiện một lần, không phải mỗi lần khởi động. */
export async function takePendingCheckout(userId: string | null | undefined): Promise<string | null> {
  const { value } = await Preferences.get({ key: KEY });
  if (!value) return null;
  await clearPendingCheckout();
  return resumableTransaction(value, userId, Date.now());
}
