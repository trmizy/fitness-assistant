import { Request, Response, NextFunction } from "express";

/**
 * Guard theo role cho ai-service. So `req.context.role` với danh sách role cho phép, sai thì trả 403
 * `{ error: "Insufficient role" }`. PHẢI mount sau `requireAuth`.
 *
 * `req.context.role` lấy từ JWT đã xác minh khi caller là người dùng đi thẳng vào (Bearer), còn khi
 * caller chứng minh INTERNAL_SERVICE_SECRET (gateway/service) thì lấy từ header `x-user-role` do gateway
 * chèn; nhánh này an toàn chỉ khi ai-service không bị lộ trực tiếp ra internet công khai. Ở dev, cổng 3003
 * được mở cho tiện (và khi chưa đặt secret, role cũng đọc từ header), nên đừng giả `x-user-role` ở production.
 */
export function requireRole(roles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!roles.includes(req.context?.role)) {
      res.status(403).json({ error: "Insufficient role" });
      return;
    }
    next();
  };
}
