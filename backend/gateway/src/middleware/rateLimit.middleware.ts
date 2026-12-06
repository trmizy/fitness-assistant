import rateLimit from "express-rate-limit";
import type { Request } from "express";

// Các limiter ở đây đều theo IP (xem trust proxy trong app.ts); số liệu chỉnh được qua biến môi trường.
// Đọc số nguyên dương từ env, giá trị rỗng/sai/<=0 thì dùng mặc định.
function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Các đường dẫn ảnh công khai được tính vào bucket media
const PUBLIC_IMAGE_READ_PREFIXES = [
  "/media/pt-physique/",
  "/media/gym-photos/",
  "/uploads/profile-photos/",
  "/uploads/gym-photos/",
] as const;

/** Request GET/HEAD đọc ảnh công khai dùng bucket riêng, rộng hơn, thay vì hạn mức API mặc định 100 req/60s. */
export function isPublicImageReadRequest(req: Pick<Request, "method" | "path">): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  return PUBLIC_IMAGE_READ_PREFIXES.some((prefix) => req.path.startsWith(prefix));
}

export const rateLimiter = rateLimit({
  windowMs: parsePositiveIntEnv(process.env.RATE_LIMIT_WINDOW_MS, 60_000),
  limit: parsePositiveIntEnv(process.env.RATE_LIMIT_MAX_REQUESTS, 100),
  skip: isPublicImageReadRequest,
  message: "Too many requests from this IP, please try again later.",
  standardHeaders: true,
  legacyHeaders: false,
});

// Bucket riêng, rộng tay, cho ảnh gallery/avatar công khai để một trang khám phá với 20+ thẻ không
// ăn hết hạn mức API chung. Request không phải GET/HEAD vẫn tính vào rateLimiter.
export const mediaRateLimiter = rateLimit({
  windowMs: parsePositiveIntEnv(process.env.MEDIA_RATE_LIMIT_WINDOW_MS, 60_000),
  limit: () => parsePositiveIntEnv(process.env.MEDIA_RATE_LIMIT_MAX_REQUESTS, 1000),
  skip: (req) => !isPublicImageReadRequest(req),
  message: "Too many media requests from this IP, please try again later.",
  standardHeaders: true,
  legacyHeaders: false,
});

// Limiter chặt hơn cho các endpoint /auth/* nhạy cảm (đăng nhập, đăng ký, xác minh/gửi lại OTP,
// đặt lại mật khẩu) vì đây là chỗ bị dò mật khẩu/spam. Các lời gọi vòng đời phiên
// (/auth/verify, /auth/refresh, /auth/logout, /auth/me*) vẫn nằm dưới rateLimiter chung. Mặc định 20 request / 15 phút theo IP.
export const authRateLimiter = rateLimit({
  windowMs: parsePositiveIntEnv(process.env.AUTH_RATE_LIMIT_WINDOW_MS, 900_000), // 15 min
  limit: parsePositiveIntEnv(process.env.AUTH_RATE_LIMIT_MAX_REQUESTS, 20),
  message: "Too many authentication requests from this IP, please try again later.",
  standardHeaders: true,
  legacyHeaders: false,
});

// Limiter chặt hơn cho /ai/ask và /ai/ask/stream: mỗi request gọi LLM thật và tốn tiền thật,
// khác với các endpoint CRUD rẻ mà limiter chung ở trên được tính cho. Mặc định 20 request / phút theo IP.
export const aiAskRateLimiter = rateLimit({
  windowMs: parsePositiveIntEnv(process.env.AI_ASK_RATE_LIMIT_WINDOW_MS, 60_000),
  limit: parsePositiveIntEnv(process.env.AI_ASK_RATE_LIMIT_MAX_REQUESTS, 20),
  message: "Too many AI requests from this IP, please slow down.",
  standardHeaders: true,
  legacyHeaders: false,
});
