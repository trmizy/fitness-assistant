import { ROLE_HOME, isSafeReturnPath } from "./landing";

/**
 * "Quay lại đây sau khi đăng nhập" cho link mở app lúc CHƯA đăng nhập và app khởi động nguội (cold start).
 *
 * Lý do tồn tại (N17M-08). Guard theo vai trò đưa khách chưa đăng nhập tới /login kèm route họ định vào làm `from`,
 * lấy từ `usePathname()`. Khi app đang chạy (warm) thì đúng. Khi cold start, expo-router chưa công bố thông tin
 * route lúc guard render lần đầu (trên Android URL ban đầu là một Promise nên store vẫn giữ mặc định
 * `pathname: "/"`), nên guard lưu `from: "/"`: một path hợp lệ trong app nhưng chỉ dẫn về trang chủ của vai trò,
 * đúng chỗ người dùng tới sau khi đăng nhập, còn link phòng gym thì mất.
 *
 * Bản thân link thì biết sớm và chính xác hơn: `redirectSystemPath` (app/+native-intent.tsx) thấy nó trước khi
 * có màn hình nào render. Nó để link lại ở đây, và guard/màn login đọc lại khi `from` thiếu hoặc vô nghĩa.
 *
 * Thời gian sống cố ý ngắn để không rò sang tài khoản khác:
 *  - chỉ nhớ link cold start (link đầu tiên), không nhớ link warm vì chúng có `from` đáng tin;
 *  - bị xoá ngay khi BẤT KỲ guard nào ở trạng thái đã đăng nhập render (link đã được phục vụ, hoặc không dành
 *    cho tài khoản này) và khi đăng xuất;
 *  - hết hạn sau {@link PENDING_RETURN_TTL_MS}, nên link bị bỏ quên không chuyển hướng một lần đăng nhập sau đó;
 *  - chỉ nằm trong bộ nhớ module: app bị tắt là quên.
 * Mọi ứng viên vẫn phải qua `isSafeReturnPath` (chỉ nhận path nội bộ, tránh open redirect).
 */
export const PENDING_RETURN_TTL_MS = 30 * 60 * 1000;

let pending: { path: string; at: number } | null = null;

/** Path đáng để quay lại: nội bộ và không phải gốc "/", vì "/" chỉ có nghĩa "đưa tôi về trang chủ". */
export function isMeaningfulReturnPath(path: string | null | undefined): path is string {
  return isSafeReturnPath(path) && path !== "/";
}

/** Gốc workspace của từng vai trò ("/client", "/pt", ...) suy ra từ ROLE_HOME, cộng với chính các màn home. */
const BARE_ROOTS: ReadonlySet<string> = new Set([
  "/",
  ...Object.values(ROLE_HOME),
  ...Object.values(ROLE_HOME).map((home) => home.slice(0, home.indexOf("/", 1))),
]);

/**
 * Path chỉ có nghĩa "đâu đó trong workspace của tôi" ("/", "/client", "/client/dashboard", ...).
 * Khi cold start, router mount "/" trước rồi chuyển tới gốc workspace nên guard thấy "/client", trông như path thật
 * nhưng KHÔNG phải nơi link định tới (log thiết bị, N17M-08). Path như vậy không bao giờ được đè lên link đã nhớ.
 * Query/hash bị bỏ qua.
 */
export function isBareWorkspaceRoot(path: string | null | undefined): boolean {
  if (typeof path !== "string") return false;
  const bare = path.split(/[?#]/)[0].replace(/\/+$/, "") || "/";
  return BARE_ROOTS.has(bare);
}

/**
 * Chọn giữa thứ guard thấy (`candidate`) và link cold start đã nhớ: candidate cụ thể thì thắng; candidate là
 * gốc workspace hoặc thiếu thì nhường link đã nhớ; không có link thì dùng nguyên candidate (cold start thường
 * vẫn kết thúc ở trang chủ của vai trò).
 */
export function pickReturnPath(
  candidate: string | null | undefined,
  remembered: string | null | undefined,
): string | null {
  const specific = isMeaningfulReturnPath(candidate) && !isBareWorkspaceRoot(candidate);
  if (specific) return candidate;
  if (isMeaningfulReturnPath(remembered)) return remembered;
  return isMeaningfulReturnPath(candidate) ? candidate : null;
}

export function rememberReturnPath(path: string | null | undefined, now: number = Date.now()): void {
  if (isMeaningfulReturnPath(path)) pending = { path, at: now };
}

/** Path đã nhớ nếu còn hạn; KHÔNG xoá nó (login đọc từ hai nơi). */
export function peekReturnPath(now: number = Date.now()): string | null {
  if (!pending) return null;
  if (now - pending.at > PENDING_RETURN_TTL_MS || now < pending.at) {
    pending = null;
    return null;
  }
  return pending.path;
}

export function clearReturnPath(): void {
  pending = null;
}

/**
 * AWS-MOB-ISO-01: bấm "Đăng xuất" chủ động khác với phiên bị rớt giữa chừng. Guard từng mang màn hình đang rời
 * đi (vd kết quả thanh toán) làm `from`, nên tài khoản đăng nhập KẾ TIẾP bị đưa lại đúng màn của người dùng
 * trước và truy vấn lại dữ liệu đó dưới danh tính mới. Khi cờ này đang bật, {@link resolveReturnPath} không
 * đề xuất gì và lần đăng nhập mới về trang chủ vai trò của chính nó. Cờ được xoá ở lần đăng nhập kế tiếp.
 */
let signedOutOnPurpose = false;

export function markSignedOutOnPurpose(): void {
  signedOutOnPurpose = true;
  pending = null;
}

export function clearSignedOutOnPurpose(): void {
  signedOutOnPurpose = false;
}

/**
 * Giá trị `from` đặt vào redirect tới /login: path guard thấy nếu có nghĩa, không thì link cold start
 * đã nhớ, không thì không có gì.
 */
export function resolveReturnPath(
  candidate: string | null | undefined,
  now: number = Date.now(),
): string | null {
  if (signedOutOnPurpose) return null;
  return pickReturnPath(candidate, peekReturnPath(now));
}

/**
 * N17M-01 / FIX8-5: cách điều hướng tới một route nằm TRONG stack riêng của một tab workspace
 * (`/client/services/gyms/<id>`, `/client/profile/wallet`, `/pt/service-orders/<id>` ...) từ bên ngoài stack đó.
 *
 * Stack của tab chưa được mount nên expo-router khởi tạo nó CHỈ với màn đích: `unstable_settings.initialRouteName`
 * của layout chỉ áp dụng cho link cold start. Khi đó màn hub (`index`) không có bên dưới, và nút back HỆ THỐNG của
 * Android thoát app thay vì về hub (mũi tên trong app vẫn đúng vì nó điều hướng tường minh). `withAnchor: true`
 * khiến expo-router (getNavigationAction.js: `initial = false` ở mọi cấp) nạp route khởi đầu bên dưới màn đích;
 * dùng được cho cả push lẫn replace. Gốc tab thuần (`/client/services?tab=contracts`, `/client/dashboard`,
 * `/pt/schedule`) không có gì để neo nên không nhận option (cờ sẽ chỉ thêm tham số `initial` thừa vào search params).
 */
const NESTED_ROUTE = /^\/(?:client|pt|admin|gym-owner)\/[^/?#]+\/[^/?#]+/;
export function anchorOptionsFor(route: string): { withAnchor: true } | undefined {
  return NESTED_ROUTE.test(route) ? { withAnchor: true } : undefined;
}
