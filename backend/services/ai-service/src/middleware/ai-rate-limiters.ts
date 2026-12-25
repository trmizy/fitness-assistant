import type { RequestHandler } from "express";
import { consumeRateLimit, type RateLimitOptions } from "./rate-limit.middleware";
import { logger } from "@gym-coach/shared";
import { RateLimitedError } from "../errors/api-error";
import { positiveIntEnv } from "../utils/env-int";
import { PAID_DAILY_RATE_CAPS, type DailyRateCapKind, type PaidAiTier } from "../subscription/ai-plans";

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

// ── Gói trả phí nâng trần theo ngày ────────────────────────────────────────
/** Tầng theo ngày nào ứng với loại trần nào của gói (PAID_DAILY_RATE_CAPS trong subscription/ai-plans.ts). */
const DAILY_CAP_KIND: Record<string, DailyRateCapKind> = {
  [askDailyBudget.name]: "ask",
  [expensiveDailyBudget.name]: "expensive",
  [internalDailyBudget.name]: "internal",
};

/** Gói đang có hiệu lực của người dùng (đã kiểm từ đơn ACTIVE trong DB), hoặc null nếu là FREE. */
export interface PaidPlanInForce {
  tier: PaidAiTier;
  /** chatPerDay chốt trong đơn lúc mua. */
  chatPerDay: number;
}
export type PaidPlanLookup = (userId: string) => Promise<PaidPlanInForce | null>;

const defaultPaidPlanLookup: PaidPlanLookup = async (userId) => {
  // Import trễ: module gói kéo theo Prisma và client HTTP, không cần cho test chỉ đụng limiter.
  const { prismaEntitlements } = await import("../subscription/ai-subscription.service");
  const order = await prismaEntitlements.activeOrder(userId, new Date());
  return order ? { tier: order.tier, chatPerDay: order.chatPerDay } : null;
};

let paidPlanLookup: PaidPlanLookup = defaultPaidPlanLookup;
const PLAN_CACHE_MS = 60_000;
const PLAN_CACHE_MAX = 5_000;
const planCache = new Map<string, { value: PaidPlanInForce | null; expires: number }>();

/** Chỉ cho test: thay nguồn tra gói (null = về mặc định) và xoá cache. */
export function __setPaidPlanLookupForTests(lookup: PaidPlanLookup | null): void {
  paidPlanLookup = lookup ?? defaultPaidPlanLookup;
  planCache.clear();
}

/**
 * Gói của người dùng, cache 60 giây trong tiến trình (mua xong gói, trần mới có hiệu lực chậm nhất 1 phút).
 * Lỗi tra cứu thì coi như FREE: trần mặc định, không nâng và cũng không chặn thêm.
 */
async function paidPlanInForce(userId: string): Promise<PaidPlanInForce | null> {
  const now = Date.now();
  const hit = planCache.get(userId);
  if (hit && hit.expires > now) return hit.value;
  let value: PaidPlanInForce | null = null;
  try {
    value = await paidPlanLookup(userId);
  } catch (err) {
    logger.warn({ err: (err as Error)?.message, userId }, "[rate-limit] paid plan lookup failed — using FREE daily caps");
    return null;
  }
  if (planCache.size >= PLAN_CACHE_MAX) planCache.clear();
  planCache.set(userId, { value, expires: now + PLAN_CACHE_MS });
  return value;
}

/** Trần theo ngày hiệu lực của một tầng: mặc định env, hoặc lớn hơn nếu gói đang có hiệu lực cho phép. */
export function effectiveDailyMax(budget: RateLimitOptions, plan: PaidPlanInForce | null): number {
  const kind = DAILY_CAP_KIND[budget.name];
  if (!kind || !plan) return budget.max;
  const planCap = PAID_DAILY_RATE_CAPS[plan.tier]?.[kind] ?? 0;
  const fromOrder = kind === "ask" ? plan.chatPerDay : 0;
  return Math.max(budget.max, planCap, fromOrder);
}

/**
 * Trừ lần lượt các tầng của một tier: theo phút, theo ngày của người dùng, rồi trần chung. Tầng nào từ
 * chối thì ném lỗi của tầng đó (429 kèm retryAfterSeconds, hoặc 503 fail closed) và các tầng sau không bị trừ.
 * Tầng theo ngày dùng trần của gói VIP / PT Pro nếu người dùng đang có gói (PAID_DAILY_RATE_CAPS).
 */
export async function consumeTier(
  perUser: readonly RateLimitOptions[],
  verifiedUserId: string | undefined,
): Promise<void> {
  const needsPlan = !!verifiedUserId && perUser.some((b) => DAILY_CAP_KIND[b.name]);
  const plan = needsPlan ? await paidPlanInForce(verifiedUserId!) : null;
  for (const budget of perUser) {
    const max = effectiveDailyMax(budget, plan);
    await consumeRateLimit(max === budget.max ? budget : { ...budget, max }, verifiedUserId);
  }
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
