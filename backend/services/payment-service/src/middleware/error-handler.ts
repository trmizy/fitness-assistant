import { NextFunction, Request, Response } from 'express';
import { logger } from '@gym-coach/shared';
import { GENERIC_FAILURE_MESSAGE } from '../utils/safe-error';

/**
 * Error middleware cuối cùng (mount ở cuối app.ts). Mọi thứ route ném hoặc reject đều rơi vào đây (xem utils/async-route-errors.ts) thay vì làm sập process.
 *
 *   Prisma "database hết kết nối / không với tới" (P1001, P1017, P2024, P2037)
 *                                   -> 503 SERVICE_BUSY (thông điệp tiếng Việt cố định, Retry-After: 5)
 *   lỗi 4xx do service sở hữu { status, code, message }  -> đúng status / code / message đó (văn bản tiếng Việt mà service chọn)
 *   lỗi 4xx khi parse request (JSON hỏng, quá lớn)    -> status đó, code REQUEST_ERROR
 *   mọi thứ khác                                  -> 500 INTERNAL_ERROR với thông điệp cố định
 * err.message KHÔNG BAO GIỜ được gửi cho client; nó được ghi log. Phong bì: { success:false, error:{ code, message } }, cùng loại mà các route admin / ví đã trả.
 */
export const SERVICE_BUSY_MESSAGE = 'Hệ thống đang quá tải, vui lòng thử lại sau ít giây.';
export const REQUEST_ERROR_MESSAGE = 'Yêu cầu không hợp lệ.';

const CONNECTION_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2037']);

/** True với lỗi Prisma nghĩa là "lúc này database không với tới được / không còn kết nối trống". */
export function isPrismaConnectionError(err: unknown): boolean {
  const e = err as { code?: unknown; errorCode?: unknown; name?: unknown } | null;
  if (!e || typeof e !== 'object') return false;
  // PrismaClientInitializationError = client không với tới / không khởi động được với database (errorCode không phải lúc nào cũng có, ví dụ host không phân giải được).
  if (e.name === 'PrismaClientInitializationError') return true;
  return (
    (typeof e.code === 'string' && CONNECTION_CODES.has(e.code)) ||
    (typeof e.errorCode === 'string' && CONNECTION_CODES.has(e.errorCode))
  );
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function apiErrorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(err);
    return;
  }
  const e = (err ?? {}) as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown; type?: unknown };

  if (isPrismaConnectionError(err)) {
    logger.error(
      { err: String(e.message ?? ''), prismaCode: String(e.code ?? (err as { errorCode?: unknown }).errorCode ?? ''), method: req.method, path: req.path },
      '[payment-service] database unavailable',
    );
    res.set('Retry-After', '5');
    res.status(503).json({ success: false, error: { code: 'SERVICE_BUSY', message: SERVICE_BUSY_MESSAGE } });
    return;
  }

  const status = typeof e.status === 'number' ? e.status : typeof e.statusCode === 'number' ? e.statusCode : 500;
  if (status >= 400 && status < 500) {
    const serviceOwned = typeof e.code === 'string' && e.code.length > 0 && typeof e.message === 'string';
    res.status(status).json({
      success: false,
      error: serviceOwned
        ? { code: e.code as string, message: e.message as string }
        : { code: 'REQUEST_ERROR', message: REQUEST_ERROR_MESSAGE },
    });
    return;
  }

  logger.error({ err: String(e.message ?? ''), method: req.method, path: req.path }, '[payment-service] unhandled route error');
  res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: GENERIC_FAILURE_MESSAGE } });
}
