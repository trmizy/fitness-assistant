import type { Request } from 'express';
import { resolveFrontendUrl } from './frontend-url';

/**
 * Gốc link web để đặt trong email gửi từ luồng có `req`. Cùng quy tắc với appBaseUrl của partner/owner-partner controller:
 * x-trusted-web-origin chỉ được tin khi request đi qua gateway (khớp secret nội bộ); không bao giờ dùng x-public-base-url.
 * Không có thì rơi về FRONTEND_URL. Trả undefined nếu cả hai đều không dùng được (thư vẫn gửi, chỉ thiếu link).
 */
export function trustedWebOrigin(req?: Request): string | undefined {
  try {
    if (req) {
      const secret = req.headers['x-gateway-secret'];
      const fromGateway =
        (Array.isArray(secret) ? secret[0] : secret) ===
        (process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production');
      const header = fromGateway ? req.headers['x-trusted-web-origin'] : undefined;
      const raw = Array.isArray(header) ? header[0] : header;
      if (raw) return raw.replace(/\/$/, '');
    }
    return resolveFrontendUrl().replace(/\/$/, '');
  } catch {
    return undefined;
  }
}
