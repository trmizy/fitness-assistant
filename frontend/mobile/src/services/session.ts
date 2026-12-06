/**
 * Khôi phục phiên: nơi duy nhất quyết định, lúc khởi động và lúc resume, người dùng còn phiên dùng được hay không.
 *
 * Lý do tồn tại: trước đây app chỉ đọc `accessToken` để quyết định. Trên mobile như vậy là chưa đủ. Access token
 * sống ngắn nên sau khi app đóng (hoặc ở nền) một lúc thì lần mở sau luôn đã cũ, nhưng app vẫn hiện như đã đăng
 * nhập, gửi request đầu tiên, nhận 401 rồi mới phản ứng. Đường code nào phát hiện trước sẽ đưa người dùng về màn
 * đăng nhập, người dùng thấy như "app lần nào cũng đăng xuất", trong khi `refreshToken` vẫn nằm trong storage,
 * còn hạn mà không ai xem tới.
 *
 * Quy tắc hiện tại: `refreshToken` quyết định có phiên hay không; `accessToken` chỉ quyết định có cần refresh
 * trước lệnh gọi đầu tiên hay không.
 */
import { Preferences } from "./storage";
import type { User } from "../types";
import { api, refreshOnce, clearStoredSession, RefreshUnavailableError } from "./api";
import { hasUsableToken, isAccessTokenExpiringSoon } from "./token";
import { readRefreshToken } from "./secureStorage";
import { tokenStore } from "./tokenStore";
import { sessionGuard, SessionChangedError } from "./sessionGuard";
import { loadServerOverride } from "../config/serverUrl";

export type BootstrapResult =
  | { status: "superseded" }
  | { status: "authenticated"; user: User | null }
  | { status: "unauthenticated" };

/** Đọc user đã cache lúc đăng nhập. Chỉ là phương án dự phòng để hiển thị,
 *  khi gọi được server thì kết quả của server luôn thắng. */
async function readCachedUser(generation: number): Promise<User | null> {
  try {
    const { value } = await Preferences.get({ key: "user" });
    sessionGuard.assertCurrent(generation);
    return value ? (JSON.parse(value) as User) : null;
  } catch (err) {
    if (err instanceof SessionChangedError) throw err;
    return null;
  }
}

/**
 * Xác nhận phiên với server và trả về user chính thức.
 *
 * Cố ý dùng POST /auth/verify thay vì /profile/me: /profile/me trả UserProfile, có `isPT` nhưng KHÔNG có `role`,
 * khôi phục từ đó sẽ lặng lẽ hạ mọi ADMIN và GYM_OWNER thành client thường ở lần mở app sau, vì AppContext suy ra
 * toàn bộ vai trò từ `user.role`. /auth/verify trả bản ghi tài khoản thật (id, email, firstName, lastName, role, isActive).
 *
 * `_skipAuthRedirect` để interceptor dùng chung vẫn thử refresh một lần khi gặp 401, nhưng không tự đẩy về /login
 * khi thất bại; hàm này báo lỗi cho nơi gọi, để lúc khởi động hiện được màn đăng nhập mà không phải reload app.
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
 *   accessToken còn hạn                      -> verify -> authenticated
 *   accessToken thiếu/sắp hết/không đọc được -> refresh -> verify -> authenticated
 *   refresh lỗi, hoặc verify vẫn lỗi         -> xoá phiên -> unauthenticated
 *
 * Lỗi mạng cố ý KHÔNG bị coi là "đã đăng xuất": không gọi được server thì giữ phiên đã lưu và cho người dùng
 * vào bằng user đã cache, thay vì huỷ một phiên hoàn toàn hợp lệ chỉ vì tàu chui vào hầm.
 */
export async function bootstrapSession(): Promise<BootstrapResult> {
  const generation = sessionGuard.current();
  try {
    // PHẢI chạy đầu tiên. Web đọc địa chỉ server đã lưu đồng bộ từ localStorage ngay lúc import api.ts;
    // AsyncStorage không có đọc đồng bộ nên địa chỉ đã lưu được nạp ở đây, trước khi request đầu tiên
    // bên dưới kịp đi tới địa chỉ mặc định.
    await loadServerOverride();

    const [{ value: accessToken }, refreshToken] = await sessionGuard.run(generation, () => Promise.all([
      Preferences.get({ key: "accessToken" }),
      readRefreshToken(),
    ]));
    // Nạp tokenStore (bộ nhớ) từ storage TRƯỚC, trước khi có request nào đi qua interceptor ở phía dưới
    // (interceptor đọc đồng bộ từ tokenStore chứ không đọc storage). Bỏ bước này thì mọi request trong và sau
    // bootstrap trông như chưa đăng nhập dù phiên hợp lệ vẫn nằm trong storage.
    sessionGuard.assertCurrent(generation);
    tokenStore.set(accessToken);

    // Refresh token mới là thứ định nghĩa "ở đây có một phiên".
    if (!hasUsableToken(refreshToken)) {
      await clearStoredSession(generation);
      return { status: "unauthenticated" };
    }

    if (isAccessTokenExpiringSoon(accessToken)) {
      try {
        const refreshed = await refreshOnce();
        if (!hasUsableToken(refreshed)) {
          // Server từ chối refresh token: phiên thực sự đã hết.
          await clearStoredSession(generation);
          return { status: "unauthenticated" };
        }
      } catch (err) {
        if (err instanceof RefreshUnavailableError) {
          // Không gọi được server. Giữ phiên và cho vào bằng user đã cache; request thành công đầu tiên
          // sau đó sẽ chỉnh lại cho đúng.
          return { status: "authenticated", user: await readCachedUser(generation) };
        }
        throw err;
      }
    }

    try {
      const user = await verifySessionWithServer();
      if (user) {
        // Giữ cache khớp với server (đổi vai trò, đổi tên, v.v.).
        await sessionGuard.run(generation, () => Preferences.set({ key: "user", value: JSON.stringify(user) }));
        return { status: "authenticated", user };
      }
      await clearStoredSession(generation);
      return { status: "unauthenticated" };
    } catch (err) {
      sessionGuard.assertCurrent(generation);
      const status = (err as { response?: { status?: number } })?.response?.status;

      // 401/403 sau khi đã thử refresh nghĩa là phiên đã chết thật.
      if (status === 401 || status === 403) {
        await clearStoredSession(generation);
        return { status: "unauthenticated" };
      }

      // Các lỗi còn lại (offline, 5xx, timeout) là chuyện của server chứ không phải của phiên.
      // Giữ đăng nhập bằng user đã cache; request thành công kế tiếp sẽ sửa lại.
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
 * Không có bước này, app resume sau nhiều giờ phải đợi request đầu tiên thất bại mới biết token đã chết:
 * người dùng thấy màn hình lỗi/trống chớp nhoáng, hoặc bị đẩy về đăng nhập dù phiên vốn vẫn cứu được.
 *
 * Chỉ trả false khi phiên thực sự mất (không có refresh token, hoặc refresh bị từ chối), nơi gọi nên coi đó
 * là "đăng xuất". Lỗi mạng trả true: không gọi được server không đồng nghĩa với chưa xác thực.
 */
export async function ensureFreshAccessToken(): Promise<boolean> {
  const generation = sessionGuard.current();
  try {
    // tokenStore đã là giá trị mới nhất đang biết (nạp lúc bootstrap, đồng bộ ở mọi lần login/refresh),
    // nên không cần Preferences.get riêng.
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
      // Server không với tới không có nghĩa phiên đã chết, xem comment ở đầu hàm.
      if (err instanceof RefreshUnavailableError) return true;
      throw err;
    }
  } catch {
    return true; // xem comment ở đầu hàm: không đăng xuất ai vì một lệnh gọi mạng thất bại
  }
}
