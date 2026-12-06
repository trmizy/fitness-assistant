import type { NextFunction, Request, Response } from 'express';
import { logger, sanitizeUrlForLog } from '@gym-coach/shared';
import { localizeErrorBody } from '../utils/error-messages.vi';

/**
 * N09C-02 / N-A-01: mọi response lỗi JSON của gym-service đi qua `localizeErrorBody` (xem utils/error-messages.vi.ts)
 * ngay trước khi
 * được ghi ra: thông điệp hiển thị cho người dùng là tiếng Việt, giữ nguyên mã lỗi, và lỗi 5xx không bao giờ mang văn
 * bản Prisma, đường dẫn file hay dòng stack.
 * Mount một lần trong app.ts, ngay sau body parser, nên bao phủ mọi router (owner, client, pt, admin, internal) và cả
 * entry Lambda.
 */
export function localizeErrors(req: Request, res: Response, next: NextFunction): void {
  const json = res.json.bind(res);
  res.json = ((body?: unknown) => {
    let out = body;
    try {
      out = localizeErrorBody(res.statusCode, body, (original) => logger.error({ path: sanitizeUrlForLog(req.path), original }, 'gym-service: 5xx message withheld from the client'));
    // Lỗi khi việt hóa thì gửi nguyên body gốc, không làm hỏng response.
    } catch {
      out = body;
    }
    return json(out);
  }) as Response['json'];
  next();
}
