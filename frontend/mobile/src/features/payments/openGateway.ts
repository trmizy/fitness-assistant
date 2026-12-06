import * as WebBrowser from "expo-web-browser";
import { router } from "expo-router";

import { PAYMENT_RETURN_PREFIX, resultHref, returnHintFromUrl, txnIdFromReturnUrl } from "./payments";
import { clearPendingCheckout, rememberPendingCheckout } from "./pendingCheckout";
import { rememberPaymentReturn } from "./paymentReturnStore";

/**
 * Phase 14.1: mở trang thanh toán của cổng (web: services/paymentGateway.ts).
 *
 * Trang được mở trong tab trình duyệt hệ thống (Custom Tab trên Android) trong khi app vẫn sống bên dưới,
 * không mở trong chính app. Tab kết thúc theo một trong hai cách và cả hai đều đưa tới cùng một màn:
 *   - cổng redirect về `fitnessassistant://client/payments/result?txnId=…` (payment-service chọn link này cho
 *     checkout bắt đầu bằng MOBILE_CHECKOUT), việc này đóng tab; hoặc
 *   - người trả tiền tự đóng tab: đã trả, đã huỷ hay chỉ thoát ra thì ta không đoán.
 * Màn kết quả sau đó gọi `POST /me/payments/:id/sync`; không có gì từ tab hay link được coi là bằng chứng
 * đã thanh toán.
 *
 * Nếu app bị kill khi tab đang mở, promise này mất theo. Vì vậy mã giao dịch được ghi xuống trước
 * (pendingCheckout.ts) và lần khởi động kế tiếp đưa người dùng tới màn kết quả, dù deep link của cổng
 * có sống sót qua cold start hay không.
 */
let open = false;

export async function openPaymentGateway({
  url,
  transactionId,
  userId,
  returnTo,
}: {
  url: string;
  transactionId: string | null;
  /** Ai bắt đầu checkout; bản ghi để tiếp tục chỉ được hiện lại cho đúng người này. */
  userId: string | null | undefined;
  /** Đường dẫn trong app mà màn kết quả cho phép quay lại (vd bước yêu cầu PT). Được làm sạch cả khi lưu lẫn khi đọc. */
  returnTo?: string | null;
}): Promise<void> {
  // Mỗi lần chỉ một tab: bấm lần hai khi tab đầu còn đang mở sẽ mở thêm trang thanh toán thứ hai
  // cho cùng một giao dịch.
  if (open) return;
  open = true;
  try {
    if (transactionId && userId) await rememberPendingCheckout(transactionId, userId);
    if (returnTo) await rememberPaymentReturn(transactionId, userId, returnTo);
    const result = await WebBrowser.openAuthSessionAsync(url, PAYMENT_RETURN_PREFIX);
    // Đã quay lại trong cùng process của app: kết quả của chính tab là đủ để vào màn kết quả.
    await clearPendingCheckout();
    const fromLink = result.type === "success" ? txnIdFromReturnUrl(result.url) : null;
    const hint = result.type === "success" ? returnHintFromUrl(result.url) : null;
    router.navigate(resultHref(fromLink ?? transactionId, hint) as never);
  } finally {
    open = false;
  }
}
