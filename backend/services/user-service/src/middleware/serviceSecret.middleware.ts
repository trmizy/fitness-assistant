import { createHash, timingSafeEqual } from "crypto";
import { Request, Response, NextFunction } from "express";
import { logger } from "@gym-coach/shared";

// Các service từng đặt tên biến env khác nhau cho cùng một secret dùng chung (auth/user dùng INTERNAL_SERVICE_SECRET,
// chat dùng INTERNAL_API_SECRET). Chấp nhận cả hai giá trị, kèm các giá trị mặc định của dev, để container dev hiện có
// (đặt tên lệch nhau) vẫn gọi được nhau mà không phải sửa docker-compose.
// Production nên đặt cả hai biến thành CÙNG một chuỗi ngẫu nhiên dài.
//
// Giá trị mặc định của dev chỉ được chấp nhận ngoài production: trước đây file này nhận chúng vô điều kiện, nghĩa là ai biết
// chuỗi công khai đó (nằm ngay trong source control) cũng giả được request nội bộ trên production, bất kể
// INTERNAL_SERVICE_SECRET thật là gì.
const IS_PRODUCTION = process.env.NODE_ENV === "production";
const PRIMARY = process.env.INTERNAL_SERVICE_SECRET;
const SECONDARY = process.env.INTERNAL_API_SECRET;
const DEV_DEFAULTS = [
  "dev_internal_service_secret_change_in_production",
  "dev_internal_api_secret_change_in_production",
];
// Ngoài production cũng KHÔNG nhận chuỗi mặc định khi deployment đã cấu hình một secret thật (không phải chuỗi mặc định): một môi
// trường staging/demo chạy thiếu NODE_ENV=production mà vẫn nhận chuỗi công khai thì ai đọc repo cũng gọi được /internal, rồi từ đó
// gián tiếp tới các endpoint tiền của payment-service. Chuỗi mặc định chỉ còn được nhận khi chưa cấu hình secret thật nào (dev local
// dùng mặc định của compose) hoặc khi ALLOW_INSECURE_DEV_SECRETS=true được đặt rõ ràng. Cùng luật với payment-service.
const HAS_REAL_SECRET = [PRIMARY, SECONDARY].some((v) => !!v && !DEV_DEFAULTS.includes(v));
const ALLOW_DEV_DEFAULTS =
  !IS_PRODUCTION && (!HAS_REAL_SECRET || (process.env.ALLOW_INSECURE_DEV_SECRETS ?? "").toLowerCase() === "true");
const ACCEPTED = [
  ...new Set(
    [PRIMARY, SECONDARY, ...(ALLOW_DEV_DEFAULTS ? DEV_DEFAULTS : [])].filter(
      (v): v is string => !!v,
    ),
  ),
];

// Production: nếu cả hai secret đều thiếu, là giá trị mặc định dev, hoặc ngắn hơn 32 ký tự thì từ chối khởi động.
if (IS_PRODUCTION) {
  const isWeak = (v?: string) =>
    !v || DEV_DEFAULTS.includes(v) || v.length < 32;
  if (isWeak(PRIMARY) && isWeak(SECONDARY)) {
    logger.error(
      "INTERNAL_SERVICE_SECRET/INTERNAL_API_SECRET missing, default, or under 32 chars in production — refusing to start.",
    );
    process.exit(1);
  }
}

if (ACCEPTED.length === 0) {
  logger.error(
    "Neither INTERNAL_SERVICE_SECRET nor INTERNAL_API_SECRET is set; /internal/* endpoints will reject all requests",
  );
}

/**
 * True khi `value` là một trong các secret dùng chung được chấp nhận (so sánh theo thời gian không đổi). Middleware client-IP dùng
 * hàm này để phân biệt request đi qua gateway (gateway gắn x-gateway-secret) với request không qua gateway. Giá trị rỗng luôn false.
 */
export function isAcceptedServiceSecret(value: string | undefined | null): boolean {
  if (!value) return false;
  const digest = (v: string) => createHash("sha256").update(v).digest();
  const given = digest(value);
  let ok = false;
  for (const accepted of ACCEPTED) {
    if (timingSafeEqual(given, digest(accepted))) ok = true;
  }
  return ok;
}

/**
 * Bảo vệ các endpoint /internal/*: chỉ service khác có chung ít nhất một secret nội bộ hợp lệ mới gọi được (header
 * x-service-secret). Fail-closed: nếu chưa cấu hình secret nào thì trả 503, không cho qua.
 */
export function serviceSecretMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  if (ACCEPTED.length === 0) {
    return res.status(503).json({
      error: "Internal endpoint disabled: no internal secret configured",
    });
  }
  // Chỉ nhận secret qua header x-service-secret; giá trị không nằm trong danh sách chấp nhận thì 401.
  const provided = req.headers["x-service-secret"];
  const value = Array.isArray(provided) ? provided[0] : provided;
  if (!value || !ACCEPTED.includes(value)) {
    return res.status(401).json({ error: "Invalid service secret" });
  }
  return next();
}
