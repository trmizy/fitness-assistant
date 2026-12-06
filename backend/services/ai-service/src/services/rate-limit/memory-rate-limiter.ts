/**
 * Bộ đếm cửa sổ cố định trong tiến trình, chỉ cho dev local/Docker. Một tiến trình Express có một event loop Node.js, nên `consume()` sửa
 * Map đồng bộ, không có `await` giữa lúc đọc và ghi bộ đếm; thứ tự đó (không phải khoá nào) làm nó an toàn trước race với request đồng
 * thời trong cùng một tiến trình. Nó không chia sẻ gì giữa các tiến trình, đó là lý do Lambda dùng backend DynamoDB (xem comment đầu
 * dynamodb-rate-limiter.ts).
 *
 * "Provider local có thể đơn giản" (theo spec rate limit đang cài đặt): ở đây không có I/O nào để lỗi, nên không có trường hợp lỗi hạ tầng /
 * fail closed; `consume` của interface RateLimiter chỉ đơn giản không bao giờ reject.
 */
import type { RateLimiter, RateLimitParams, RateLimitResult } from "./types";

interface Bucket {
  count: number;
  windowStart: number;
}

// Chặn tăng trưởng không giới hạn trong tiến trình dev chạy lâu với nhiều key/cửa sổ khác nhau. Không phải cơ chế đảm bảo tính đúng:
// bucket bị loại chỉ bắt đầu đếm lại ở request sau, như thể TTL đã thu hồi nó.
const MAX_BUCKETS = 10_000;

export class MemoryRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  async consume({ key, max, windowSeconds }: RateLimitParams): Promise<RateLimitResult> {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const windowStart = Math.floor(nowSeconds / windowSeconds) * windowSeconds;
    const bucketKey = `${key}:${windowStart}`;

    const existing = this.buckets.get(bucketKey);
    const count = (existing?.windowStart === windowStart ? existing.count : 0) + 1;
    this.buckets.set(bucketKey, { count, windowStart });

    if (this.buckets.size > MAX_BUCKETS) this.evictExpired(nowSeconds);

    return {
      allowed: count <= max,
      count,
      max,
      retryAfterSeconds: windowStart + windowSeconds - nowSeconds,
    };
  }

  private evictExpired(nowSeconds: number): void {
    // Mọi cửa sổ của service này đều ngắn hơn một giờ, nên bucket có cửa sổ bắt đầu hơn một giờ trước chắc chắn không còn được tăng nữa: xoá
    // an toàn bất kể cỡ cửa sổ của nó.
    for (const [bucketKey, bucket] of this.buckets) {
      if (nowSeconds - bucket.windowStart > 3600) this.buckets.delete(bucketKey);
    }
  }

  /** Chỉ để test: xoá hết bộ đếm để các suite không rò trạng thái giữa các case. */
  reset(): void {
    this.buckets.clear();
  }
}
