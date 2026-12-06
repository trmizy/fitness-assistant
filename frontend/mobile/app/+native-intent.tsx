import { resultHref, returnHintFromUrl, txnIdFromReturnUrl } from "../src/features/payments/payments";
import { gymAppLinkRoute } from "../src/features/services/gymAppLink";
import { rememberReturnPath } from "../src/config/returnPath";

/**
 * Viết lại deep link đến trước khi Expo Router định tuyến.
 *
 * Có hai loại link bị can thiệp. Thứ nhất là lượt quay về của cổng thanh toán
 * `fitnessassistant://client/payments/result?txnId=…&status=…` (Phase 14.1). `status` bị bỏ có chủ đích:
 * màn kết quả phải hỏi server, và route mang `status=success` sẽ khiến người ta đọc nó. Phần còn lại đúng bằng
 * href mà openPaymentGateway tự điều hướng tới, nên hai đường tới (link và promise của tab trình duyệt
 * resolve) trỏ cùng một route thay vì xếp chồng hai màn kết quả. Thứ duy nhất giữ lại là gợi ý `gw=failed`
 * chỉ để hiển thị, khi ZaloPay báo mã không thành công (N17M-03).
 *
 * Thứ hai là Android App Link `https://gymini.vn/gyms/<id>` (link chia sẻ phòng gym): mở chi tiết phòng gym
 * ở workspace client. Khi chưa đăng nhập, guard của workspace client đưa người dùng tới /login kèm route đó
 * làm `from`, nên đăng nhập xong họ vào đúng phòng gym; vai trò khác gặp màn của guard.
 *
 * Mọi link khác đi qua không đổi.
 */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string {
  try {
    const gymRoute = gymAppLinkRoute(path);
    if (gymRoute) return rememberColdStart(gymRoute, initial);
    if (/(^|\/\/|\/)client\/payments\/result(\?|$)/.test(path)) {
      return rememberColdStart(resultHref(txnIdFromReturnUrl(path), returnHintFromUrl(path)), initial);
    }
  } catch {
    // Không bao giờ để link sai định dạng làm app crash lúc khởi động; cứ định tuyến nguyên như nó đến.
  }
  return path;
}

/**
 * N17M-08: khi COLD start, guard theo vai trò chưa đọc được route mà nó đang bảo vệ (expo-router chưa công bố),
 * nên khách chưa đăng nhập bị đưa tới /login với `from: "/"` và mất link. Link được biết ngay tại đây, trước khi
 * có màn nào render; để lại cho guard và màn login dùng. Link warm không được nhớ: guard đọc route của chúng
 * đáng tin, và nhớ chúng chỉ kéo dài thời gian một link cũ có thể sống sót (xem config/returnPath về vòng đời).
 */
function rememberColdStart(route: string, initial: boolean): string {
  if (initial) rememberReturnPath(route);
  return route;
}
