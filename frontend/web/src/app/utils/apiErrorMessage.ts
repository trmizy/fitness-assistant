/**
 * Một câu tiếng Việt từ lỗi API — không bao giờ để lộ mã lỗi thô (VD SYNTHETIC_RECORD_NOT_TRANSACTABLE) ra toast.
 * Ưu tiên câu tiếng Việt của server; nếu không có thì dùng bảng ánh xạ mã; cuối cùng là câu dự phòng.
 */
export const SYNTHETIC_RECORD_NOT_TRANSACTABLE = "SYNTHETIC_RECORD_NOT_TRANSACTABLE";
export const SYNTHETIC_NOTICE = "Đây là dữ liệu minh hoạ, chưa thể giao dịch.";

const CODE_MESSAGES: Record<string, string> = {
  [SYNTHETIC_RECORD_NOT_TRANSACTABLE]: SYNTHETIC_NOTICE,
};

const VIETNAMESE = /[À-ỹ]/;
const RAW_CODE = /^[A-Z0-9_]+$/;

export function apiErrorMessage(err: unknown, fallback: string, extra: Record<string, string> = {}): string {
  const data = (err as { response?: { data?: any } } | null)?.response?.data;
  const e = data?.error;
  const code: unknown = typeof e === "string" ? e : e?.code ?? data?.code;
  const message: unknown = typeof e?.message === "string" ? e.message : data?.message;
  if (typeof code === "string") {
    if (extra[code]) return extra[code];
    if (CODE_MESSAGES[code]) return CODE_MESSAGES[code];
  }
  if (typeof message === "string" && message && !RAW_CODE.test(message)) {
    if (VIETNAMESE.test(message)) return message;
  }
  if (typeof code === "string" && VIETNAMESE.test(code)) return code;
  return fallback;
}
