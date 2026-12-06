import { AsyncLocalStorage } from "async_hooks";
import type { NextFunction, Request, Response } from "express";
import { isAcceptedServiceSecret } from "./serviceSecret.middleware";

/**
 * Context theo từng request cho các service sâu bên trong, khỏi phải truyền `req` qua mọi tầng. Hiện chỉ có một thứ: địa chỉ
 * công khai mà caller dùng để vào hệ thống (`x-public-base-url`, do gateway tính và xoá bản client tự gửi trước), để link ảnh
 * thể hình của PT được ký đúng "cửa" caller đã đi vào (localhost, IP LAN, Cloudflare tunnel). Xem `PT_MEDIA_S3_PUBLIC_VIA_REQUEST`
 * trong pt-media-s3.service.ts. Giống gym-service/src/middleware/request-context.middleware.ts.
 */
interface RequestContext {
  publicBaseUrl?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function requestContextMiddleware(req: Request, _res: Response, next: NextFunction) {
  // Chỉ tin header khi request thật sự đi qua gateway (port của service này cũng được publish nên có thể bị gọi thẳng).
  // Giá trị phải có dạng http(s)://host, không có path; dấu / cuối bị cắt.
  const secret = req.headers["x-gateway-secret"];
  const fromGateway = isAcceptedServiceSecret(Array.isArray(secret) ? secret[0] : secret);
  const raw = fromGateway ? req.headers["x-public-base-url"] : undefined;
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  const publicBaseUrl = value && /^https?:\/\/[^/\s]+$/i.test(value) ? value.replace(/\/$/, "") : undefined;
  storage.run({ publicBaseUrl }, next);
}

export function currentPublicBaseUrl(): string | undefined {
  return storage.getStore()?.publicBaseUrl;
}
