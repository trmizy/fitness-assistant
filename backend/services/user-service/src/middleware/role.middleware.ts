import { Response, NextFunction } from "express";
import { AuthRequest } from "./auth.middleware";

// Chặn theo vai trò: phải đi sau authMiddleware (cần req.user); chưa đăng nhập 401, sai vai trò 403.
export function roleMiddleware(allowedRoles: string[]) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: "Authentication required" });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: "Permission denied" });
    }

    return next();
  };
}
