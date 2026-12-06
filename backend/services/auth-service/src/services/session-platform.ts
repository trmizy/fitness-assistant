/**
 * Quy tắc đăng nhập đồng thời: một tài khoản chỉ đăng nhập được tối đa trên HAI thiết bị cùng lúc, một web
 * (máy tính) và một mobile (app điện thoại). Đăng nhập mới trên một nền tảng chỉ đá phiên cũ của CHÍNH nền
 * tảng đó, nền tảng kia không bị đụng.
 *
 * Nền tảng lấy từ header `X-Gymini-Client` mà app mobile gắn vào mọi request tới gateway
 * (`mobile/<version>/<build>`; web không gửi hoặc gửi `web/<version>`). Thiếu hoặc không nhận ra thì coi là web.
 * Header do client tự đặt cũng không sao: nó chỉ quyết định phiên chiếm chỗ nào trong hai chỗ CỦA CHÍNH người
 * gọi, không bao giờ của người khác.
 */
export type SessionPlatform = "web" | "mobile";

export const SESSION_REPLACED_CODE = "SESSION_REPLACED";
export const SESSION_REPLACED_MESSAGE =
  "Tài khoản đã đăng nhập trên thiết bị khác. Bạn đã được đăng xuất khỏi thiết bị này.";

export function resolveSessionPlatform(header: string | string[] | undefined | null): SessionPlatform {
  const raw = Array.isArray(header) ? header[0] : header;
  const kind = String(raw ?? "").trim().toLowerCase().split("/")[0];
  return kind === "mobile" ? "mobile" : "web";
}
