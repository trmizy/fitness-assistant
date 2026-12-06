/**
 * The reason shown to a user when a plan generation FAILED (2026-12-06, REAL HTTP/API): the chat answered
 * "Mình chưa tạo được thực đơn lúc này (LLM call failed: ThrottlingException: Too many requests, please wait before
 * trying again.)" — the provider's raw error. Overload/timeouts get a plain-language reason, any other technical text is
 * dropped, and a reason already written for users (Vietnamese) is kept.
 */
const OVERLOADED = /throttl|too many requests|rate exceeded|service ?unavailable|model ?not ?ready|capacity|quota/i;
const TIMED_OUT = /time(d)? ?out|etimedout|econnreset|socket hang up|aborted/i;
const TECHNICAL = /exception|\berror\b|failed|\bllm\b|stack|\bat \S+ \(|econn|status code|undefined|null|json|prisma|bull/i;
const VIETNAMESE = /[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]/i;

export function userFacingFailReason(raw: string | null | undefined): string | null {
  const reason = (raw ?? "").trim();
  if (!reason) return null;
  if (OVERLOADED.test(reason)) return "hệ thống AI đang quá tải, bạn thử lại sau ít phút";
  if (TIMED_OUT.test(reason)) return "AI phản hồi quá lâu";
  if (TECHNICAL.test(reason) || !VIETNAMESE.test(reason)) return null;
  return reason.length > 200 ? `${reason.slice(0, 197)}...` : reason;
}

export const withReason = (raw: string | null | undefined): string => {
  const r = userFacingFailReason(raw);
  return r ? ` (${r})` : "";
};
