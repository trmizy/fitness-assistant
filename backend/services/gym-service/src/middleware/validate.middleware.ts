import { NextFunction, Request, Response } from 'express';
import { ZodSchema } from 'zod';

/**
 * Vòng 4 / Phase B — các route tạo/sửa brand/gym/plan từng chuyển req.body thẳng xuống tầng service với rất ít hoặc
 * không có kiểm tra
 * (xem brand/gym/plan.schemas.ts để biết mỗi cái từng thiếu gì). Middleware này chạy Zod schema ở tầng route, trước khi
 * controller/service
 * thấy body: nếu sai thì trả 400 kèm thông điệp tiếng Việt, có tên trường của chính schema, thay vì để dữ liệu xấu
 * (price=-100000,
 * durationDays=0, tên rỗng, ...) xuống tới Prisma; nếu đúng thì req.body được thay bằng dữ liệu đã parse (chuỗi đã
 * trim, kiểu đã ép)
 * để code phía sau nhận đúng thứ schema đã kiểm.
 */
export function validateBody(schema: ZodSchema) {
  return (req: Request, res: Response, next: NextFunction) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      return res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: firstIssue?.message ?? 'Dữ liệu không hợp lệ',
          fields: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
    }
    req.body = parsed.data;
    return next();
  };
}
