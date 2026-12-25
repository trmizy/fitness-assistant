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

// Secret mặc định cho dev chỉ được chấp nhận NGOÀI production. Nếu luôn chấp nhận (như file này từng làm) thì ai biết chuỗi công khai này (nó nằm
// ngay trong source control) cũng giả được request nội bộ ở production bất kể INTERNAL_SERVICE_SECRET thật là gì. Các endpoint thanh toán là bề mặt
// có tác động lớn nhất mà middleware này bảo vệ, nên nó phải fail closed.
//
// Ngoài production cũng KHÔNG nhận chuỗi mặc định khi deployment đã cấu hình một secret thật (không phải chuỗi mặc định): một môi trường
// staging/demo chạy thiếu NODE_ENV=production mà vẫn nhận chuỗi công khai thì ai đọc repo cũng gọi được các endpoint di chuyển tiền.
// Chuỗi mặc định chỉ còn được nhận khi (a) chưa cấu hình secret thật nào, tức dev local dùng giá trị mặc định của compose, hoặc
// (b) ALLOW_INSECURE_DEV_SECRETS=true được đặt rõ ràng cho máy dev.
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

// So từng secret được chấp nhận theo hằng thời gian, giống cách so chữ ký cổng (providers/signature-util.ts), để thời gian
// trả lời không lộ ra một secret đoán thử đúng bao nhiêu ký tự đầu. Băm SHA-256 trước nên hai bên luôn cùng độ dài và độ dài
// của secret thật cũng không lộ qua timingSafeEqual.
const ACCEPTED_DIGESTS = ACCEPTED.map((v) => crypto.createHash('sha256').update(v, 'utf8').digest());
function isAcceptedSecret(value: string): boolean {
  const got = crypto.createHash('sha256').update(value, 'utf8').digest();
  let ok = false;
  for (const d of ACCEPTED_DIGESTS) ok = crypto.timingSafeEqual(d, got) || ok;
  return ok;
}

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
