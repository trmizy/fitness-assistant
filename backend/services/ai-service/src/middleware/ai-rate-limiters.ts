import { createRateLimiter, type RateLimitOptions } from "./rate-limit.middleware";
import { positiveIntEnv } from "../utils/env-int";

/**
 * Ngân sách theo người dùng cho mọi route gọi model tính phí, định nghĩa một chỗ. Danh tính của
 * một bucket là `name` (key limiter là `<name>:<userId>`), nên hai route dùng chung ngân sách đúng khi
 * dùng cùng một limiter ở đây; định nghĩa max/window riêng ở từng file route từng làm cùng bucket bị lệch.
 *
 * Cả ba phải mount sau `requireAuth`: key lấy từ `req.context.userId`, là subject của JWT đã xác minh
 * hoặc `x-user-id` chỉ được nhận vì caller chứng minh INTERNAL_SERVICE_SECRET. `userId` trong body
 * request không bao giờ được dùng để tính quota.
 */
function intEnv(name: string, fallback: string): number {
  return positiveIntEnv(name, Number.parseInt(fallback, 10));
}

/**
 * Chat nhẹ: POST /ai/ask, /ai/ask/stream (mặc định 20 request / 60 giây, chỉnh bằng env AI_ASK_RATE_LIMIT_*).
 */
export const askRateLimiter = createRateLimiter({
  name: "ai-ask",
  max: intEnv("AI_ASK_RATE_LIMIT_MAX", "20"),
  windowSeconds: intEnv("AI_ASK_RATE_LIMIT_WINDOW_SECONDS", "60"),
});

/**
 * Sinh nội dung tốn phí: workout nhanh, các route vision, MỌI route generate/adjust/explain plan và gợi ý
 * cải thiện cho marketplace (mặc định 10 / 60 giây, env AI_EXPENSIVE_RATE_LIMIT_*). Dùng chung một bucket
 * có chủ đích: nếu không, hết quota /ai/generate-workout rồi chuyển sang /plans/workout/generate sẽ thành
 * một hạn mức thứ hai không bị đo.
 */
export const expensiveBudget: RateLimitOptions = {
  name: "ai-expensive",
  max: intEnv("AI_EXPENSIVE_RATE_LIMIT_MAX", "10"),
  windowSeconds: intEnv("AI_EXPENSIVE_RATE_LIMIT_WINDOW_SECONDS", "60"),
};
export const expensiveRateLimiter = createRateLimiter(expensiveBudget);

/**
 * Các lời gọi model do service phát sinh thay mặt người dùng (phân tích cycle, nháp roadmap/plan, giải thích
 * progression; mặc định 30 / 60 giây, env AI_INTERNAL_RATE_LIMIT_*). Key theo người dùng gốc mà fitness-service
 * báo trong `x-user-id`, nên người dùng dồn dập vào endpoint fitness-service rồi lan sang model cũng bị chặn
 * ở đây. Cố ý rộng hơn "ai-expensive": đây là lời gọi tư vấn kích hoạt bởi việc dùng app bình thường, và
 * fitness-service đã tự xử lý êm khi ai-service từ chối.
 */
export const internalAiRateLimiter = createRateLimiter({
  name: "ai-internal",
  max: intEnv("AI_INTERNAL_RATE_LIMIT_MAX", "30"),
  windowSeconds: intEnv("AI_INTERNAL_RATE_LIMIT_WINDOW_SECONDS", "60"),
});
