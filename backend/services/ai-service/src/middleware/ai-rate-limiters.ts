import type { RequestHandler } from "express";
import { consumeRateLimit, type RateLimitOptions } from "./rate-limit.middleware";
import { RateLimitedError } from "../errors/api-error";
import { positiveIntEnv } from "../utils/env-int";

/**
 * Ngân sách theo người dùng cho mọi route gọi model tính phí, định nghĩa một chỗ. Danh tính của
 * một bucket là `name` (key limiter là `<name>:<userId>`), nên hai route dùng chung ngân sách đúng khi
 * dùng cùng một limiter ở đây; định nghĩa max/window riêng ở từng file route từng làm cùng bucket bị lệch.
 *
 * Mỗi tier có ba tầng, kiểm theo thứ tự: theo phút (chặn dồn dập), theo ngày cho từng người (chặn một
 * người dùng hết tiền), và một trần chung cả app mỗi ngày (chặn tổng chi phí Bedrock khi nhiều người
 * cùng dùng). Cửa sổ ngày là fixed-window theo UTC (reset 07:00 giờ Việt Nam).
 *
 * Cả ba phải mount sau `requireAuth`: key lấy từ `req.context.userId`, là subject của JWT đã xác minh
 * hoặc `x-user-id` chỉ được nhận vì caller chứng minh INTERNAL_SERVICE_SECRET. `userId` trong body
 * request không bao giờ được dùng để tính quota.
 */
function intEnv(name: string, fallback: string): number {
  return positiveIntEnv(name, Number.parseInt(fallback, 10));
}

const DAY_SECONDS = 86_400;

/** Key cố định của trần chung: mọi người dùng cùng trừ vào một bộ đếm. */
export const GLOBAL_BUDGET_KEY = "all";

/**
 * Trần chung cả app mỗi ngày cho MỌI lời gọi model tính phí (chat, sinh nội dung, lời gọi nội bộ), mặc
 * định 1000 / ngày, env AI_GLOBAL_DAILY_MAX. Chạm trần thì AI tạm nghỉ đến kỳ reset, phần còn lại của app
 * vẫn chạy.
 */
export const globalDailyBudget: RateLimitOptions = {
  name: "ai-global-daily",
  max: intEnv("AI_GLOBAL_DAILY_MAX", "1000"),
  windowSeconds: DAY_SECONDS,
};

/** Chat nhẹ: POST /ai/ask, /ai/ask/stream (mặc định 20 / 60 giây, env AI_ASK_RATE_LIMIT_*). */
export const askBudget: RateLimitOptions = {
  name: "ai-ask",
  max: intEnv("AI_ASK_RATE_LIMIT_MAX", "20"),
  windowSeconds: intEnv("AI_ASK_RATE_LIMIT_WINDOW_SECONDS", "60"),
};
/** Chat nhẹ theo ngày cho mỗi người (mặc định 30 / ngày, env AI_ASK_DAILY_MAX). */
export const askDailyBudget: RateLimitOptions = {
  name: "ai-ask-daily",
  max: intEnv("AI_ASK_DAILY_MAX", "30"),
  windowSeconds: DAY_SECONDS,
};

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
/** Sinh nội dung theo ngày cho mỗi người (mặc định 10 / ngày, env AI_EXPENSIVE_DAILY_MAX). */
export const expensiveDailyBudget: RateLimitOptions = {
  name: "ai-expensive-daily",
  max: intEnv("AI_EXPENSIVE_DAILY_MAX", "10"),
  windowSeconds: DAY_SECONDS,
};

/**
 * Các lời gọi model do service phát sinh thay mặt người dùng (phân tích cycle, nháp roadmap/plan, giải thích
 * progression; mặc định 30 / 60 giây, env AI_INTERNAL_RATE_LIMIT_*). Key theo người dùng gốc mà fitness-service
 * báo trong `x-user-id`, nên người dùng dồn dập vào endpoint fitness-service rồi lan sang model cũng bị chặn
 * ở đây. Cố ý rộng hơn "ai-expensive": đây là lời gọi tư vấn kích hoạt bởi việc dùng app bình thường, và
 * fitness-service đã tự xử lý êm khi ai-service từ chối.
 */
export const internalBudget: RateLimitOptions = {
  name: "ai-internal",
  max: intEnv("AI_INTERNAL_RATE_LIMIT_MAX", "30"),
  windowSeconds: intEnv("AI_INTERNAL_RATE_LIMIT_WINDOW_SECONDS", "60"),
};
/** Lời gọi nội bộ theo ngày cho mỗi người (mặc định 40 / ngày, env AI_INTERNAL_DAILY_MAX). */
export const internalDailyBudget: RateLimitOptions = {
  name: "ai-internal-daily",
  max: intEnv("AI_INTERNAL_DAILY_MAX", "40"),
  windowSeconds: DAY_SECONDS,
};

/**
 * Trừ lần lượt các tầng của một tier: theo phút, theo ngày của người dùng, rồi trần chung. Tầng nào từ
 * chối thì ném lỗi của tầng đó (429 kèm retryAfterSeconds, hoặc 503 fail closed) và các tầng sau không bị trừ.
 */
export async function consumeTier(
  perUser: readonly RateLimitOptions[],
  verifiedUserId: string | undefined,
): Promise<void> {
  for (const budget of perUser) await consumeRateLimit(budget, verifiedUserId);
  // Không có danh tính thì consumeRateLimit ở trên đã ném 401; tới đây userId chắc chắn có.
  await consumeRateLimit(globalDailyBudget, verifiedUserId ? GLOBAL_BUDGET_KEY : undefined);
}

function createTierLimiter(perUser: readonly RateLimitOptions[]): RequestHandler {
  return async function tierRateLimitMiddleware(req, res, next): Promise<void> {
    try {
      await consumeTier(perUser, req.context?.userId);
    } catch (err) {
      if (err instanceof RateLimitedError) res.setHeader("Retry-After", String(err.retryAfterSeconds));
      next(err);
      return;
    }
    next();
  };
}

export const askTier = [askBudget, askDailyBudget] as const;
export const expensiveTier = [expensiveBudget, expensiveDailyBudget] as const;
export const internalTier = [internalBudget, internalDailyBudget] as const;

export const askRateLimiter = createTierLimiter(askTier);
export const expensiveRateLimiter = createTierLimiter(expensiveTier);
export const internalAiRateLimiter = createTierLimiter(internalTier);
