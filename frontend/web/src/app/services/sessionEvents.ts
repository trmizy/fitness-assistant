/**
 * Kênh sự kiện một tín hiệu: "phiên đã hết, đưa người dùng về login".
 *
 * Lý do tồn tại: `services/api.ts` nằm ngoài cây React nên không gọi được `useNavigate`.
 * Trước đây nó dùng `window.location.href = "/login"`, tức tải lại TOÀN BỘ trang — React bị
 * huỷ, bundle parse lại, phiên bootstrap lại, mọi dữ liệu fetch lại chỉ để hiện màn login.
 *
 * Giờ api.ts phát sự kiện ở đây, còn AppContext (nằm trong cây, có router) điều hướng thật
 * bằng React Router. Không reload, không mất state trong bộ nhớ.
 *
 * Cố ý không dùng thư viện: chỉ một sự kiện, không payload, không cần đảm bảo thứ tự.
 */

type Listener = () => void;

const listeners = new Set<Listener>();

/** Đăng ký lắng nghe; trả về hàm huỷ đăng ký. */
export function onSessionExpired(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Thông báo phiên đã mất. Gọi lặp lại vẫn an toàn — subscriber phải idempotent (điều hướng
 * tới /login hai lần không sao).
 *
 * Nếu chưa ai lắng nghe (vd. lỗi nặng trước khi React mount) thì fallback đổi location thẳng
 * (trừ khi đang ở /login hoặc /register) để người dùng không kẹt ở màn hình chết.
 */
export function emitSessionExpired(): void {
  if (listeners.size === 0) {
    if (
      typeof window !== "undefined" &&
      window.location.pathname !== "/login" &&
      window.location.pathname !== "/register"
    ) {
      window.location.href = "/login";
    }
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
 * Lý do phiên kết thúc, khi cần báo cho người dùng. Hiện chỉ có một trường hợp: một lần đăng
 * nhập mới trên cùng loại thiết bị (web / mobile) đã đẩy phiên này ra — server trả code
 * `SESSION_REPLACED` khi refresh. api.ts ghi lý do vào đây TRƯỚC khi emit, AppContext lấy ra
 * một lần rồi hiển thị. Để ở cấp module có chủ đích vì api.ts nằm ngoài cây React.
 */
export const SESSION_REPLACED_CODE = "SESSION_REPLACED";
export const SESSION_REPLACED_NOTICE =
  "Tài khoản đã đăng nhập trên thiết bị khác. Bạn đã được đăng xuất khỏi thiết bị này.";

let pendingSessionNotice: string | null = null;

/**
 * Cùng lý do đó còn được giữ trong sessionStorage (theo tab, sống ngắn, tối đa 10 phút) để màn login vẫn hiện được sau khi tải
 * lại TOÀN BỘ trang — reload một phiên đã bị đẩy ra thì module trống, và toast bắn trước khi toaster mount sẽ mất.
 * Xoá ngay khi màn login đã hiển thị xong.
 */
export const SESSION_NOTICE_STORAGE_KEY = "gymini.sessionEndedNotice";
const SESSION_NOTICE_MAX_AGE_MS = 10 * 60_000;

function storage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function setSessionNotice(message: string): void {
  pendingSessionNotice = message;
  try {
    storage()?.setItem(SESSION_NOTICE_STORAGE_KEY, JSON.stringify({ message, at: Date.now() }));
  } catch {
    /* storage bị chặn: notice trong bộ nhớ vẫn dùng được trong lần tải trang này */
  }
}

/** Màn login: đọc lý do phiên kết thúc (còn sau reload) mà không xoá — đi cặp với `consumePersistedSessionNotice`. */
export function peekPersistedSessionNotice(now = Date.now()): string | null {
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(SESSION_NOTICE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { message?: unknown; at?: unknown };
    if (typeof parsed.message !== "string" || !parsed.message) return null;
    if (typeof parsed.at === "number" && now - parsed.at > SESSION_NOTICE_MAX_AGE_MS) return null;
    return parsed.message;
  } catch {
    return null;
  }
}

/** Trả notice đang chờ đúng một lần rồi quên nó. */
export function takeSessionNotice(): string | null {
  const message = pendingSessionNotice;
  pendingSessionNotice = null;
  return message;
}

/** Xoá lý do đã lưu (gọi sau khi màn login đã hiển thị) và trả về nó. */
export function consumePersistedSessionNotice(now = Date.now()): string | null {
  const message = peekPersistedSessionNotice(now);
  try {
    storage()?.removeItem(SESSION_NOTICE_STORAGE_KEY);
  } catch {
    /* không có gì để dọn */
  }
  return message;
}
