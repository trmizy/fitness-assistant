import { Request, Response, NextFunction } from "express";

// Giới hạn tần suất cho các endpoint không cần đăng nhập mà GỬI EMAIL khi được gọi:
// POST /auth/register/resend và POST /auth/password-reset/request.
//
// Khác loginRateLimit (chỉ đếm lần thất bại), ở đây mọi request đều được đếm: mỗi request có thể làm một
// email rơi vào hộp thư của ai đó, nên chính lần "thành công" mới là thứ cần giới hạn.
// - Khoá theo scope + ip + email. Sau gateway thì `req.ip` là địa chỉ của chính gateway với mọi người gọi,
//   nên thực tế đây là trần theo từng email: không ai dội được vào một hộp thư. Cooldown theo email trong
//   authService (một lần gửi mỗi phút) là lớp mịn hơn; ở đây giới hạn cửa sổ dài hơn.
// - 5 request mỗi 15 phút, vượt thì trả 429 kèm Retry-After.
// - Dùng Map trong bộ nhớ: MVP một instance, cùng đánh đổi có chủ đích như loginRateLimit.

const WINDOW_MS = 15 * 60 * 1000;
const MAX_REQUESTS = 5;

export function createEmailActionRateLimit(scope: string) {
  const buckets = new Map<string, { count: number; resetAt: number }>();

  return function emailActionRateLimit(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    const now = Date.now();
    // Dọn định kỳ (khi quá 5000 khoá) để Map không phình mãi.
    if (buckets.size > 5000) {
      for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
    }

    const ip = (req.ip || req.headers["x-forwarded-for"] || "unknown")
      .toString()
      .split(",")[0]
      .trim();
    const email = (req.body?.email || "").toString().trim().toLowerCase();
    const key = `${scope}|${ip}|${email}`;
    const bucket = buckets.get(key);

    if (!bucket || bucket.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + WINDOW_MS });
      return next();
    }

    if (bucket.count >= MAX_REQUESTS) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        error: `Bạn đã yêu cầu quá nhiều lần, thử lại sau ${retryAfterSec}s`,
      });
    }

    bucket.count += 1;
    return next();
  };
}
