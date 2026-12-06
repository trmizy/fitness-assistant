/**
 * Rate limit theo từng người dùng cho các route của ai-service gọi thẳng Bedrock mà người dùng cuối
 * truy cập được. Khôi phục lớp bảo vệ mà `aiAskRateLimiter` của Express gateway cũ từng làm cho `/ai/ask`
 * và `/ai/ask/stream`, vì nay traffic có thể vào thẳng Lambda này (API Gateway → AI Lambda → Bedrock),
 * không còn tiến trình gateway giữ trạng thái đếm.
 *
 * PHẢI mount SAU `requireAuth` trên mọi route dùng nó. `req.context.userId` chỉ đáng tin sau requireAuth:
 * hoặc là subject của Bearer JWT mà service đã tự xác minh với auth-service, hoặc là `x-user-id` chỉ được
 * nhận vì caller chứng minh INTERNAL_SERVICE_SECRET (xem doc trong auth.middleware.ts). File này không
 * đọc `x-user-id` / `x-user-role`, chỉ đọc `req.context`; vì vậy request không qua được auth sẽ không
 * tới đây và trình duyệt không thể xin thêm quota bằng cách đổi header `x-user-id`.
 *
 * Fail closed khi hạ tầng lỗi (mục 7 của spec rate limit): mọi route dùng middleware này sẽ gọi model
 * Bedrock tính phí nếu được cho qua. Nếu RATE_LIMIT_PROVIDER=dynamodb mà limiter không đánh giá được
 * (DynamoDB không tới được, lỗi quyền, response sai dạng) thì từ chối request bằng 503 đã làm sạch,
 * không bao giờ mặc định cho qua, vì như vậy sự cố hạ tầng sẽ thành chi phí Bedrock không giới hạn.
 * Provider `memory` và `off` không có kiểu lỗi này (xem file của từng provider).
 */
import { Request, Response, NextFunction, RequestHandler } from "express";
import { logger } from "@gym-coach/shared";
import { ApiError, RateLimitUnavailableError, RateLimitedError } from "../errors/api-error";
import { RateLimitInfrastructureError } from "../services/rate-limit/types";
import { getRateLimiter, resolveRateLimitProvider } from "../services/rate-limit/provider";

export interface RateLimitOptions {
  /**
   * Tên bucket, gắn làm tiền tố của key: các route/tier khác nhau không bao giờ dùng chung bộ đếm
   * dù cùng một người dùng (ví dụ "ai-ask" và "ai-expensive").
   */
  name: string;
  max: number;
  windowSeconds: number;
}

/**
 * Lõi limiter dạng hàm ném lỗi, để một domain command (ví dụ các lệnh queue*Generation) kiểm tra
 * được một thao tác tốn phí với cùng bucket, cùng key (`<name>:<userId đã xác minh>`), cùng fixed-window
 * và cùng hành vi fail-closed như middleware của route bên dưới. Ném RateLimitedError (429),
 * RateLimitUnavailableError (503) hoặc ApiError 401; trả về bình thường nghĩa là thao tác được cho qua.
 * `userId` phải lấy từ req.context / danh tính đã xác minh, không bao giờ từ body request.
 */
export async function consumeRateLimit(
  options: RateLimitOptions,
  userId: string | undefined,
): Promise<void> {
  const provider = resolveRateLimitProvider();
  if (provider === "off") return;

  if (!userId) {
    // Từ chối hẳn (thay vì lặng lẽ cho qua) để một lỗi routing sau này không vô tình cấp quota không đo đếm.
    throw new ApiError("UNAUTHORIZED", "Rate limiting requires an authenticated identity", 401);
  }

  const limiter = getRateLimiter(provider);
  if (!limiter) return;

  try {
    const result = await limiter.consume({
      key: `${options.name}:${userId}`,
      max: options.max,
      windowSeconds: options.windowSeconds,
    });
    if (!result.allowed) {
      const retryAfterSeconds = Math.max(1, result.retryAfterSeconds);
      throw new RateLimitedError(`Too many requests. Try again in ${retryAfterSeconds}s.`, retryAfterSeconds);
    }
  } catch (err) {
    if (err instanceof RateLimitInfrastructureError) {
      logger.error(
        { err: err.message, name: options.name, userId },
        "[rate-limit] limiter unavailable — failing closed for a Bedrock-calling route",
      );
      // Cố ý ném RateLimitUnavailableError thay vì lỗi gốc: message gốc không bao giờ tới client (không lộ tên
      // bảng DynamoDB, region hay text lỗi AWS trong body).
      throw new RateLimitUnavailableError();
    }
    throw err;
  }
}

// Middleware cho route: gọi consumeRateLimit, gắn Retry-After khi bị 429, rồi chuyển lỗi cho error handler.
export function createRateLimiter(options: RateLimitOptions): RequestHandler {
  return async function rateLimitMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      await consumeRateLimit(options, req.context?.userId);
    } catch (err) {
      if (err instanceof RateLimitedError) {
        res.setHeader("Retry-After", String(err.retryAfterSeconds));
      }
      next(err);
      return;
    }
    next();
  };
}
