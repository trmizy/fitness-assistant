import { NextFunction, Request, RequestHandler, Response } from 'express';

/**
 * Bọc handler async của Express để promise bị reject được chuyển sang `next(err)` thay vì thành
 * unhandled promise rejection.
 *
 * Express 4 (bản dự án đang dùng) chỉ tự bắt lỗi ĐỒNG BỘ trong route handler — promise reject từ handler
 * `async` không có try/catch riêng thì Express không thấy gì. Ở Node.js hiện đại, unhandled rejection mặc định
 * làm sập process, nên một lỗi DB thoáng qua ở handler không được bọc (từng có vài chỗ trong service này —
 * xem listPublic của gym.controller.ts, endpoint CÔNG KHAI, không cần đăng nhập, lưu lượng cao) có thể làm sập
 * cả service cho mọi người dùng, chứ không chỉ làm hỏng riêng request đó.
 */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
