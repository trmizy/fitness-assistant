/**
 * Khôi phục phiên — nơi duy nhất quyết định, lúc khởi động và lúc app quay lại, xem
 * người dùng còn phiên dùng được hay không.
 *
 * Lý do tồn tại: trước đây app chỉ nhìn `accessToken`. Như vậy là không đủ: access token
 * sống ngắn, nên sau khi app đóng (hoặc chạy nền) một lúc thì lần mở sau token luôn đã cũ,
 * nhưng app vẫn render như đã đăng nhập, bắn request đầu tiên, nhận 401 rồi mới phản ứng.
 * Đường code nào phát hiện trước sẽ đẩy người dùng về trang login, nên họ thấy như "lần nào
 * cũng bị đăng xuất" dù `refreshToken` vẫn nằm trong storage, còn hạn mà không ai dùng tới.
 *
 * Quy tắc hiện tại: `refreshToken` quyết định có phiên hay không; `accessToken` chỉ quyết
 * định có cần refresh trước request đầu tiên hay không.
 */
import { webStorage } from "./webStorage";
import type { User } from "../types";
import { api, refreshOnce, clearStoredSession, RefreshUnavailableError } from "./api";
import { hasUsableToken, isAccessTokenExpiringSoon } from "./token";
import { readRefreshToken } from "./secureStorage";
import { tokenStore } from "./tokenStore";
import { sessionGuard, SessionChangedError } from "./sessionGuard";

export type BootstrapResult =
  | { status: "superseded" }
  | { status: "authenticated"; user: User | null }
  | { status: "unauthenticated" };

/** Đọc user cache đã ghi lúc login. Chỉ là phương án dự phòng để hiển thị —
 *  khi gọi được server thì kết quả của server luôn thắng. */
async function readCachedUser(generation: number): Promise<User | null> {
  try {
    const { value } = await webStorage.get({ key: "user" });
    sessionGuard.assertCurrent(generation);
    return value ? (JSON.parse(value) as User) : null;
  } catch (err) {
    if (err instanceof SessionChangedError) throw err;
    return null;
  }
}

/**
 * Xác nhận phiên với server và trả về user chuẩn.
 *
 * Cố ý dùng POST /auth/verify thay vì /profile/me: /profile/me trả UserProfile, có `isPT`
 * nhưng KHÔNG có `role` — khôi phục từ đó sẽ âm thầm hạ mọi ADMIN và GYM_OWNER xuống client
 * thường ở lần mở app sau, vì AppContext suy ra toàn bộ role từ `user.role`. /auth/verify
 * trả bản ghi tài khoản thật (id, email, firstName, lastName, role, isActive).
 *
 * `_skipAuthRedirect` vẫn cho interceptor dùng chung thử refresh một lần khi gặp 401, nhưng
 * không cho nó redirect cứng sang /login khi thất bại — hàm này báo lỗi lại cho nơi gọi,
 * để lúc khởi động hiển thị màn login mà không phải tải lại app.
 */
async function verifySessionWithServer(): Promise<User | null> {
  const { data } = await api.post(
    "/auth/verify",
    {},
    { _skipAuthRedirect: true } as never,
  );
  return (data?.user as User) ?? null;
}

/**
 * Khôi phục phiên trước khi router render bất cứ thứ gì.
 *
 *   không có refreshToken                    -> unauthenticated
 *   accessToken còn tươi                     -> verify -> authenticated
 *   accessToken thiếu/sắp hết/không đọc được -> refresh -> verify -> authenticated
 *   refresh lỗi, hoặc verify vẫn lỗi         -> xoá phiên -> unauthenticated
 *
 * Lỗi mạng cố ý KHÔNG bị coi là "đã đăng xuất": nếu không gọi được server thì giữ phiên đã
 * lưu và cho vào bằng user cache, thay vì huỷ một phiên còn hợp lệ chỉ vì mất mạng tạm thời.
 *
 * Trả "superseded" khi trong lúc chạy có đăng nhập/đăng xuất khác (sessionGuard đổi generation),
 * kết quả này không còn áp dụng nữa.
 */
export async function bootstrapSession(): Promise<BootstrapResult> {
  const generation = sessionGuard.current();
  try {
    const [{ value: accessToken }, refreshToken] = await sessionGuard.run(generation, () => Promise.all([
      webStorage.get({ key: "accessToken" }),
      readRefreshToken(),
    ]));
    // Vòng 4 / Phase D3 — nạp tokenStore (bộ nhớ) từ storage TRƯỚC, khi chưa có request nào
    // đi qua interceptor (interceptor giờ đọc tokenStore đồng bộ thay vì đọc storage). Bỏ bước
    // này thì mọi request trong/sau bootstrap trông như chưa đăng nhập dù storage vẫn có phiên tốt.
    sessionGuard.assertCurrent(generation);
    tokenStore.set(accessToken);

    // Refresh token mới là thứ định nghĩa "có phiên ở đây".
    if (!hasUsableToken(refreshToken)) {
      await clearStoredSession(generation);
      return { status: "unauthenticated" };
    }

    if (isAccessTokenExpiringSoon(accessToken)) {
      try {
        const refreshed = await refreshOnce();
        if (!hasUsableToken(refreshed)) {
          // Server từ chối refresh token — phiên đã thật sự hết.
          await clearStoredSession(generation);
          return { status: "unauthenticated" };
        }
      } catch (err) {
        if (err instanceof RefreshUnavailableError) {
          // Không gọi được server. Giữ phiên và cho vào bằng user cache; request thành công
          // đầu tiên sau đó sẽ đồng bộ lại.
          return { status: "authenticated", user: await readCachedUser(generation) };
        }
        throw err;
      }
    }

    try {
      const user = await verifySessionWithServer();
      if (user) {
        // Giữ cache khớp với server (đổi role, đổi tên, ...).
        await sessionGuard.run(generation, () => webStorage.set({ key: "user", value: JSON.stringify(user) }));
        return { status: "authenticated", user };
      }
      await clearStoredSession(generation);
      return { status: "unauthenticated" };
    } catch (err) {
      sessionGuard.assertCurrent(generation);
      const status = (err as { response?: { status?: number } })?.response?.status;

      // 401/403 sau khi đã thử refresh nghĩa là phiên thật sự chết.
      if (status === 401 || status === 403) {
        await clearStoredSession(generation);
        return { status: "unauthenticated" };
      }

      // Các lỗi khác (offline, 5xx, timeout) là lỗi phía server, không phải lỗi phiên.
      // Giữ đăng nhập bằng user cache; request thành công kế tiếp sẽ sửa lại.
      return { status: "authenticated", user: await readCachedUser(generation) };
    }
  } catch (err) {
    if (err instanceof SessionChangedError) return { status: "superseded" };
    console.error("[session] bootstrap failed", err);
    return { status: "unauthenticated" };
  }
}

/**
 * Chủ động refresh khi app quay lại foreground.
 *
 * Không có bước này, app mở lại sau nhiều giờ phải đợi request đầu tiên thất bại mới biết
 * token đã chết — người dùng thấy màn hình trống/lỗi thoáng qua, hoặc bị đẩy về login dù phiên
 * hoàn toàn khôi phục được.
 *
 * Chỉ trả false khi phiên thật sự mất (không có refresh token, hoặc refresh bị từ chối) —
 * nơi gọi nên coi đó là "đăng xuất". Lỗi mạng trả true: không với tới server không đồng nghĩa
 * chưa đăng nhập.
 */
export async function ensureFreshAccessToken(): Promise<boolean> {
  const generation = sessionGuard.current();
  try {
    // Vòng 4 / Phase D3 — tokenStore đã là giá trị mới nhất (nạp lúc bootstrap, đồng bộ ở mọi
    // lần login/refresh) nên không cần tự đọc storage nữa.
    const accessToken = tokenStore.get();
    const refreshToken = await readRefreshToken();
    sessionGuard.assertCurrent(generation);

    if (!hasUsableToken(refreshToken)) return false;
    if (!isAccessTokenExpiringSoon(accessToken)) return true;

    try {
      const refreshed = await refreshOnce();
      sessionGuard.assertCurrent(generation);
      return hasUsableToken(refreshed);
    } catch (err) {
      // Server không với tới được không có nghĩa phiên đã chết — xem doc comment.
      if (err instanceof RefreshUnavailableError) return true;
      throw err;
    }
  } catch {
    return true; // xem doc comment — không đăng xuất ai chỉ vì một lần gọi mạng lỗi
  }
}
