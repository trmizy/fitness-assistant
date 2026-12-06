/**
 * Kênh sự kiện một tín hiệu: "phiên đã hết, đưa người dùng về màn đăng nhập".
 *
 * Tồn tại vì `services/api.ts` nằm ngoài cây React nên không dùng được hook điều hướng. Nó phát sự kiện
 * ở đây; AppContext (trong cây) lắng nghe và xoá trạng thái đăng nhập, rồi các guard RequireRole thấy
 * `isAuthenticated` false sẽ redirect về /login.
 *
 * Port từ services/sessionEvents.ts của web, khác một điểm: nhánh dự phòng khi không có listener của web
 * gán `window.location.href`, RN không có. Ở đây luôn có listener trước khi có gì phát sự kiện (AppContext
 * đăng ký đồng bộ lúc mount, còn nơi duy nhất gọi trước đó là session bootstrap thì tắt redirect bằng
 * `_skipAuthRedirect`). Nên thiếu listener là lỗi nối dây thật, và cảnh báo rõ ràng hữu ích hơn là che đi
 * bằng một lần điều hướng chạy trước khi router tồn tại.
 *
 * Cố ý không dùng thư viện: một sự kiện, không payload, không cần đảm bảo thứ tự.
 */

type Listener = () => void;

const listeners = new Set<Listener>();

/** Đăng ký lắng nghe; trả về hàm huỷ đăng ký. */
export function onSessionExpired(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Thông báo phiên đã mất. Gọi lặp lại không sao: các listener được kỳ vọng idempotent
 * (điều hướng về màn đăng nhập hai lần là vô hại).
 */
export function emitSessionExpired(): void {
  if (listeners.size === 0) {
    console.warn(
      "[sessionEvents] session expired with no listener attached — the user will not be sent to login",
    );
    return;
  }
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (err) {
      console.error("[sessionEvents] listener failed", err);
    }
  }
}

/**
 * Lý do phiên kết thúc, khi cần báo cho người dùng. Hiện chỉ có một trường hợp: một lần đăng nhập mới trên
 * cùng loại thiết bị (web / mobile) đã đăng xuất phiên này, server trả mã `SESSION_REPLACED` ở lệnh refresh.
 * api.ts ghi lại ở đây TRƯỚC khi phát sự kiện, và AppContext lấy ra đúng một lần để báo cho người dùng (Alert).
 * Để ở cấp module có chủ đích vì api.ts nằm ngoài cây React.
 */
export const SESSION_REPLACED_CODE = "SESSION_REPLACED";
export const SESSION_REPLACED_NOTICE =
  "Tài khoản đã đăng nhập trên thiết bị khác. Bạn đã được đăng xuất khỏi thiết bị này.";

let pendingSessionNotice: string | null = null;

export function setSessionNotice(message: string): void {
  pendingSessionNotice = message;
}

/** Trả về thông báo đang chờ một lần rồi xoá. */
export function takeSessionNotice(): string | null {
  const message = pendingSessionNotice;
  pendingSessionNotice = null;
  return message;
}
