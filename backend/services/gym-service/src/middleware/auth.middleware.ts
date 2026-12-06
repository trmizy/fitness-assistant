import { Request, Response, NextFunction } from 'express';
import { logger } from '@gym-coach/shared';
import { authServiceClient } from '../clients/auth-service.client';

export interface AuthUser {
  userId: string;
  role: string;
  email: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser | null;
    }
  }
}

/**
 * Xác thực JWT của người gọi trực tiếp với auth-service — cùng cách fitness-service/user-service/chat-service đang dùng
 * cho các route công khai hướng gateway (xem authMiddleware của fitness-service).
 *
 * Cách này THAY cho việc tin thẳng header x-user-id/x-user-role trong request như trước. Các header đó ai cũng đặt
 * được,
 * và cổng của gym-service được publish thẳng ra host trong docker-compose.dev.yml — đi vòng qua gateway rồi tự đặt
 * x-user-id/x-user-role từng có thể mạo danh bất kỳ user hay vai trò nào, kể cả ADMIN/GYM_OWNER. Tự verify JWT nghĩa là
 * kẻ tấn công
 * cần một token thật, hợp lệ của đúng danh tính muốn mạo danh — không chỉ biết tên header — bất kể request tới service
 * bằng đường nào.
 *
 * Middleware KHÔNG tự trả 401: không có Bearer token, hoặc verify thất bại (chỉ ghi log), thì `req.user = null` và đi
 * tiếp.
 * Route bắt buộc đăng nhập phải nối thêm `requireAuth` ngay sau; route tùy chọn (vd GET /gyms/:gymId/reviews,
 * /media/gym-photos/:photoId)
 * chỉ dùng extractUser để lấy danh tính nếu có.
 */
export async function extractUser(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    req.user = null;
    next();
    return;
  }

  const token = authHeader.substring(7);
  try {
    const data = await authServiceClient.verifyToken(`Bearer ${token}`);
    const payload = data?.user;
    req.user = payload?.id
      ? { userId: payload.id, role: payload.role ?? '', email: payload.email ?? '' }
      : null;
    next();
  } catch (error) {
    logger.warn({ err: (error as Error).message }, '[gym-service] token verification failed');
    req.user = null;
    next();
  }
}

// Chưa có req.user (chưa đăng nhập / token sai) -> 401.
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!req.user?.userId) {
    res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    return;
  }
  next();
}

// Chỉ cho các vai trò liệt kê qua; người dùng chưa xác thực hoặc sai vai trò -> 403 FORBIDDEN.
export function requireRoles(...roles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user?.userId || !roles.includes(req.user.role)) {
      res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Insufficient permissions' } });
      return;
    }
    next();
  };
}
