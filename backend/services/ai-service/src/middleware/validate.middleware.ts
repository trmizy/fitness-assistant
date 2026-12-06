import { Request, Response, NextFunction } from "express";
import { ZodSchema, ZodError, ZodTypeAny } from "zod";
import { formatErrorResponse } from "../errors/api-error";

/**
 * Middleware kiểm tra `req.body` theo Zod schema. Thành công thì giá trị đã parse (và ép kiểu) thay
 * `req.body`; thất bại thì trả ngay 400 có cấu trúc.
 */
export function validateBody<T>(schema: ZodSchema<T>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      res
        .status(400)
        .json(
          formatErrorResponse("VALIDATION_ERROR", formatZodError(result.error)),
        );
      return;
    }
    req.body = result.data;
    next();
  };
}

/**
 * Middleware kiểm tra `req.query` theo Zod schema (lỗi trả 400 như validateBody).
 */
export function validateQuery(schema: ZodTypeAny) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      res
        .status(400)
        .json(
          formatErrorResponse("VALIDATION_ERROR", formatZodError(result.error)),
        );
      return;
    }
    // Ép kiểu: handler đọc query đã validate qua req.query sau middleware này.
    (req as any).query = result.data;
    next();
  };
}

function formatZodError(err: ZodError): string {
  return err.errors
    .map((e) => `${e.path.join(".") || "body"}: ${e.message}`)
    .join("; ");
}
