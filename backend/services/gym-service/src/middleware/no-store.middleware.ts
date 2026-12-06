import type { NextFunction, Request, Response } from 'express';

/**
 * Response của owner / admin / xem trước là dữ liệu theo từng người, có thể chứa bản nháp hoặc URL ảnh đã ký: không
 * được cache ở bất kỳ đâu
 * (plan §12.7: `Cache-Control: no-store, private` + `Vary: Authorization`). Gateway không tự thêm cache.
 */
export function noStorePrivate(_req: Request, res: Response, next: NextFunction): void {
  res.set('Cache-Control', 'no-store, private');
  res.set('Vary', 'Authorization');
  next();
}
