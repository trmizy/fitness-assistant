import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { logger } from '@gym-coach/shared';

const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const PRIMARY = process.env.INTERNAL_SERVICE_SECRET;
const SECONDARY = process.env.INTERNAL_API_SECRET;
const DEV_DEFAULTS = [
  'dev_internal_service_secret_change_in_production',
  'dev_internal_api_secret_change_in_production',
];

// Secret mặc định của dev chỉ được chấp nhận NGOÀI production. Trước đây file này luôn nhận chúng, nghĩa là bất kỳ ai
// biết chuỗi công khai
// này (nó nằm ngay trong source control) có thể giả request nội bộ ở production bất kể INTERNAL_SERVICE_SECRET thực sự
// đặt là gì.
// Ngoài production cũng KHÔNG nhận chuỗi mặc định khi deployment đã cấu hình một secret thật (không phải chuỗi mặc định): một môi
// trường staging/demo chạy thiếu NODE_ENV=production mà vẫn nhận chuỗi công khai thì ai đọc repo cũng gọi được /internal, rồi từ đó
// gián tiếp tới các endpoint tiền của payment-service. Chuỗi mặc định chỉ còn được nhận khi chưa cấu hình secret thật nào (dev local
// dùng mặc định của compose) hoặc khi ALLOW_INSECURE_DEV_SECRETS=true được đặt rõ ràng. Cùng luật với payment-service.
const HAS_REAL_SECRET = [PRIMARY, SECONDARY].some((v) => !!v && !DEV_DEFAULTS.includes(v));
const ALLOW_DEV_DEFAULTS =
  !IS_PRODUCTION && (!HAS_REAL_SECRET || (process.env.ALLOW_INSECURE_DEV_SECRETS ?? '').toLowerCase() === 'true');
const ACCEPTED = [
  ...new Set(
    [PRIMARY, SECONDARY, ...(ALLOW_DEV_DEFAULTS ? DEV_DEFAULTS : [])].filter(
      (v): v is string => !!v,
    ),
  ),
];

// Production mà cả hai secret đều thiếu / là mặc định / ngắn hơn 32 ký tự thì từ chối khởi động.
if (IS_PRODUCTION) {
  const isWeak = (v?: string) => !v || DEV_DEFAULTS.includes(v) || v.length < 32;
  if (isWeak(PRIMARY) && isWeak(SECONDARY)) {
    logger.error(
      'INTERNAL_SERVICE_SECRET/INTERNAL_API_SECRET missing, default, or under 32 chars in production — refusing to start.',
    );
    process.exit(1);
  }
}

if (ACCEPTED.length === 0) {
  logger.error(
    'Neither INTERNAL_SERVICE_SECRET nor INTERNAL_API_SECRET is set; /internal/* endpoints will reject all requests',
  );
}

// So theo hằng thời gian (băm SHA-256 để hai bên cùng độ dài), giống payment-service/user-service.
const ACCEPTED_DIGESTS = ACCEPTED.map((v) => crypto.createHash('sha256').update(v, 'utf8').digest());
function isAcceptedSecret(value: string): boolean {
  const got = crypto.createHash('sha256').update(value, 'utf8').digest();
  let ok = false;
  for (const d of ACCEPTED_DIGESTS) ok = crypto.timingSafeEqual(d, got) || ok;
  return ok;
}

// Cổng cho /internal/*: không cấu hình secret nào -> 503 (tắt endpoint); thiếu hoặc sai header x-service-secret -> 401.
export function serviceSecretMiddleware(req: Request, res: Response, next: NextFunction) {
  if (ACCEPTED.length === 0) {
    return res.status(503).json({ error: 'Internal endpoint disabled: no internal secret configured' });
  }
  const provided = req.headers['x-service-secret'];
  const value = Array.isArray(provided) ? provided[0] : provided;
  if (!value || !isAcceptedSecret(value)) {
    return res.status(401).json({ error: 'Invalid service secret' });
  }
  return next();
}
