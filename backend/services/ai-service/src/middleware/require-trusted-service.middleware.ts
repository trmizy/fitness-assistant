import { Request, Response, NextFunction } from "express";
import { logger } from "@gym-coach/shared";
import { ApiError } from "../errors/api-error";

/**
 * Giới hạn route chỉ cho caller service-to-service thật (fitness-service).
 *
 * PHẢI mount SAU `requireAuth`. Quyết định chỉ đọc `req.context.callerKind`, do requireAuth suy ra từ
 * thứ client không giả được: request là "service" chỉ khi chứng minh INTERNAL_SERVICE_SECRET VÀ không
 * mang bearer của người dùng. Header như `x-internal-token: <đoán>` hay `x-user-role: ADMIN` từ trình duyệt
 * hoặc sai secret (khi đó phải có JWT hợp lệ và thành caller "user") hoặc, đi qua Express gateway, tới nơi
 * kèm bearer của người dùng ("gateway_user"). Cả hai đều không được nhận ở đây. Chỉ so secret là không đủ
 * vì gateway gắn cùng secret đó vào mọi request /ai/* nó proxy cho người dùng đã đăng nhập.
 */
export function requireTrustedService(req: Request, _res: Response, next: NextFunction): void {
  if (req.context?.callerKind === "service") {
    next();
    return;
  }
  logger.warn(
    { path: req.path, callerKind: req.context?.callerKind ?? "unknown", userId: req.context?.userId },
    "[ai-service] service-only route refused a non-service caller",
  );
  next(new ApiError("FORBIDDEN", "This endpoint is restricted to internal services", 403));
}
