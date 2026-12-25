import { consumeTier, expensiveTier } from "../middleware/ai-rate-limiters";
import { chargeQuotaOrThrow } from "../middleware/ai-quota.middleware";

/**
 * Cổng kiểm soát cho SINH NỘI DUNG THEO HÀNG ĐỢI TÍNH PHÍ, ép ở domain command (các hàm queue*Generation trong conversation.service.ts) thay vì
 * ở route HTTP, để mọi điểm vào (route REST /plans/* và luồng propose/revise dinh dưỡng trong chat AI) cùng trừ vào MỘT hạn mức
 * "ai-expensive" theo người dùng đúng một lần cho mỗi lần sinh. Gọi SAU các kiểm tra quyền sở hữu/hợp lệ và TRƯỚC khi tạo dòng plan hay
 * publish job: request bị từ chối không để lại plan mồ côi và không đưa gì vào hàng đợi.
 *
 * `verifiedUserId` phải là actor đã xác thực (req.context.userId / danh tính agent), không bao giờ là giá trị trong body request. Ném
 * RateLimitedError (429, retryAfterSeconds) hoặc RateLimitUnavailableError (503, fail closed); trả về bình thường nghĩa là được nhận.
 *
 * Đây là trừ hạn mức, KHÔNG phải idempotency key: hai lần gọi giống hệt là hai lần sinh (xem V-T012_1_IMPLEMENTATION_REPORT.md về thiết kế
 * operation-ID bền vững cần được duyệt).
 */
export async function admitBillableGeneration(verifiedUserId: string): Promise<void> {
  // Per-minute + per-user daily + app-wide daily cost caps (ai-rate-limiters.ts consumeTier).
  await consumeTier(expensiveTier, verifiedUserId);
  // The plan allowance ("heavy" unit, subscription/ai-quota.ts) — after the rate limit, so a burst refused
  // there never spends a unit. Throws AiQuotaExceededError (402) in enforce mode; a no-op when AI_QUOTA_MODE=off.
  // A unit is not given back if the queued generation later fails (same policy as the rate-limit charges above).
  await chargeQuotaOrThrow(verifiedUserId, undefined, "heavy");
}
