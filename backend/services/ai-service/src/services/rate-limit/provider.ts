/**
 * Chọn backend rate limit theo RATE_LIMIT_PROVIDER:
 *   dynamodb → DynamoDbRateLimiter (production AWS Lambda; xem comment của nó vì sao chỉ backend này an toàn giữa các môi trường thực thi
 *              Lambda đồng thời)
 *   memory   → MemoryRateLimiter (mặc định cho dev local/Docker)
 *   off      → không dựng limiter nào; consumeRateLimit trong rate-limit.middleware.ts kiểm "off" trước khi gọi getRateLimiter() và bỏ qua
 *              việc giới hạn (route đi tiếp bình thường)
 *
 * Mặc định "memory" khi không đặt, khôi phục ít nhất lớp bảo vệ trong cùng tiến trình mà limiter của Express gateway cũ từng có: deployment
 * container/local không đặt biến env này không còn hoàn toàn không được bảo vệ như ai-service từng như vậy trước khi có module này.
 * Giá trị lạ làm ném lỗi ngay thay vì rơi về giá trị nào đó.
 */
import type { RateLimiter } from "./types";
import { MemoryRateLimiter } from "./memory-rate-limiter";
import { DynamoDbRateLimiter } from "./dynamodb-rate-limiter";

export type RateLimitProviderName = "memory" | "dynamodb" | "off";

export function resolveRateLimitProvider(
  env: NodeJS.ProcessEnv = process.env,
): RateLimitProviderName {
  const raw = (env.RATE_LIMIT_PROVIDER ?? "").trim().toLowerCase();
  if (raw === "dynamodb" || raw === "off" || raw === "memory") return raw;
  if (raw) {
    throw new Error(
      `Unsupported RATE_LIMIT_PROVIDER "${raw}". Expected one of: memory, dynamodb, off.`,
    );
  }
  return "memory";
}

let cached: { provider: RateLimitProviderName; limiter: RateLimiter } | undefined;

/**
 * Trả undefined cho "off": người gọi phải kiểm resolveRateLimitProvider() trước; hàm này không bao giờ dựng một limiter rồi bị bỏ qua.
 */
export function getRateLimiter(
  provider: RateLimitProviderName = resolveRateLimitProvider(),
): RateLimiter | undefined {
  if (provider === "off") return undefined;
  if (cached?.provider === provider) return cached.limiter;

  const limiter = provider === "dynamodb" ? new DynamoDbRateLimiter() : new MemoryRateLimiter();
  cached = { provider, limiter };
  return limiter;
}

/** Chỉ để test: buộc lần getRateLimiter() kế tiếp dựng mới. */
export function resetRateLimiterCache(): void {
  cached = undefined;
}
