/**
 * Công tắc "Nhận khách mới" của PT: phần logic thuần (không React) để test được.
 * Nguồn dữ liệu duy nhất là UserProfile.isAcceptingClients / notAcceptingReason (user-service) — không có bản sao ở nơi khác.
 */
export const ACCEPTING_REASON_MAX = 500;

export type AcceptingState = { accepting: boolean; reason: string };

/** Đọc từ phản hồi GET /profile/me. Hồ sơ cũ chưa có cột thì mặc định là đang nhận khách (khớp default của schema). */
export function readAcceptingState(raw: any): AcceptingState {
  const p = raw?.profile ?? raw ?? {};
  return {
    accepting: p.isAcceptingClients !== false,
    reason: typeof p.notAcceptingReason === "string" ? p.notAcceptingReason : "",
  };
}

/** Lý do gửi lên server: cắt khoảng trắng, rỗng thành null, tối đa 500 ký tự. Bật nhận khách thì không gửi lý do. */
export function reasonForRequest(accepting: boolean, draft: string): string | null | undefined {
  if (accepting) return undefined;
  const t = draft.trim().slice(0, ACCEPTING_REASON_MAX);
  return t === "" ? null : t;
}

/** Áp kết quả dự kiến vào cache `my-profile` (cập nhật lạc quan); giữ nguyên các trường khác. */
export function applyAcceptingToProfileCache(old: any, accepting: boolean, reason: string | null | undefined): any {
  if (!old) return old;
  const patch = { isAcceptingClients: accepting, notAcceptingReason: accepting ? null : (reason ?? null) };
  return old.profile ? { ...old, profile: { ...old.profile, ...patch } } : { ...old, ...patch };
}
