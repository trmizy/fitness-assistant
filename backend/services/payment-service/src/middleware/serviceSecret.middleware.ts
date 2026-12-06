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
const ACCEPTED = [
  ...new Set(
    [PRIMARY, SECONDARY, ...(IS_PRODUCTION ? [] : DEV_DEFAULTS)].filter(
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

export function serviceSecretMiddleware(req: Request, res: Response, next: NextFunction) {
  if (ACCEPTED.length === 0) {
    return res.status(503).json({ error: 'Internal endpoint disabled: no internal secret configured' });
  }
  const provided = req.headers['x-service-secret'];
  const value = Array.isArray(provided) ? provided[0] : provided;
  if (!value || !ACCEPTED.includes(value)) {
    return res.status(401).json({ error: 'Invalid service secret' });
  }
  return next();
}
