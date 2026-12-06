import { Request, Response, NextFunction } from "express";

// Rate limiter đơn giản trong bộ nhớ cho /auth/login.
// - Khoá theo ip + email (thiếu email thì chỉ theo ip).
// - Chỉ đếm lần đăng nhập THẤT BẠI (thành công thì trừ lại). Chặn dò mật khẩu khi sai liên tiếp mà không phạt
//   người dùng thật đăng nhập bình thường nhiều lần (nhiều tab, bộ test tự động...).
// - 5 lần thất bại trong cửa sổ 15 phút thì trả 429.
// - Map trong bộ nhớ: MVP một instance, nhiều instance thì cần chuyển sang Redis.
// Cố ý không thêm thư viện npm mới nên package.json không đổi.

const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;

const buckets = new Map<string, { count: number; resetAt: number }>();

function keyFor(req: Request): string {
  const ip = (req.ip || req.headers["x-forwarded-for"] || "unknown")
    .toString()
    .split(",")[0]
    .trim();
  const email = (req.body?.email || "").toString().trim().toLowerCase();
  return `${ip}|${email}`;
}

export function loginRateLimit(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  // Dọn định kỳ (khi quá 5000 khoá) để Map không phình mãi.
  if (buckets.size > 5000) {
    const now = Date.now();
    for (const [k, v] of buckets) if (v.resetAt < now) buckets.delete(k);
  }
  const k = keyFor(req);
  const now = Date.now();
  const bucket = buckets.get(k);

  // Chặn cứng: đã quá giới hạn mà cửa sổ còn hiệu lực.
  if (bucket && bucket.resetAt > now && bucket.count >= MAX_ATTEMPTS) {
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader("Retry-After", String(retryAfterSec));
    return res.status(429).json({
      error: `Quá nhiều lần đăng nhập sai, thử lại sau ${retryAfterSec}s`,
    });
  }

  // Đếm trước lần thử này; khi response kết thúc với status 2xx (đăng nhập thành công) thì trừ lại.
  // Nhờ vậy chỉ các lần thất bại (401 / 403...) mới cộng dồn.
  if (!bucket || bucket.resetAt <= now) {
    buckets.set(k, { count: 1, resetAt: now + WINDOW_MS });
  } else {
    bucket.count += 1;
  }

  res.on("finish", () => {
    const after = buckets.get(k);
    if (!after) return;
    if (res.statusCode >= 200 && res.statusCode < 300) {
      // Thành công thì không phạt.
      after.count = Math.max(0, after.count - 1);
      if (after.count === 0 && after.resetAt > now) buckets.delete(k);
    }
  });

  return next();
}
