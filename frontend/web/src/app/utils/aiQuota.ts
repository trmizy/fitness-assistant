/**
 * The one sentence shown when a request is refused because the user's AI allowance is used up
 * (ai-service answers 402 AI_QUOTA_EXCEEDED). A definite answer, unlike a network failure: retrying
 * the same request will not help until the day/period rolls over or the plan is upgraded.
 */
export const AI_QUOTA_EXCEEDED_MESSAGE = "Bạn đã dùng hết lượt AI của gói hiện tại. Xem gói AI để dùng tiếp.";

export const AI_PLAN_PATH = "/client/ai-plan";

export function isAiQuotaExceeded(error: unknown): boolean {
  const r = (error as { response?: { status?: number; data?: any } })?.response;
  return r?.status === 402 || r?.data?.error?.code === "AI_QUOTA_EXCEEDED";
}
