import { Request, Response, NextFunction } from 'express';
import { logger } from '@gym-coach/shared';
import { verifyToken } from '../clients/auth-service.client';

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
 * Xác minh JWT của caller trực tiếp với auth-service, cùng mẫu mà fitness-service/user-service/chat-service đã dùng cho các route công khai hướng gateway của chúng (xem authMiddleware của fitness-service).
 *
 * Cách này THAY cho hành vi trước đây là tin thẳng các header x-user-id/x-user-role trên request đến. Đó là header HTTP thường mà ai cũng đặt được, và cổng của payment-service được publish thẳng ra host trong
 * docker-compose.dev.yml; kết hợp với provider MOCK (nay đã gỡ) của endpoint nạp ví, bỏ qua gateway và tự đặt x-user-id từng cho phép ai cũng cộng tiền giả vào BẤT KỲ ví nào. Xác minh JWT độc lập nghĩa là kẻ
 * tấn công cần một token thật, hợp lệ cho đúng danh tính họ muốn đóng giả, chứ không chỉ biết tên một header, bất kể request đến service này bằng đường nào.
 *
 * Mọi chỗ gọi trong service này đều nối `extractUser` ngay với `requireAuth` (không bao giờ dùng cho "auth tuỳ chọn" riêng), nên gộp trích danh tính và xác minh vào một lời gọi mạng ở đây không làm đổi hành vi nhìn
 * thấy từ ngoài của route nào.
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
    const data = await verifyToken(token);
    const payload = data?.user;
    req.user = payload?.id
      ? { userId: payload.id, role: payload.role ?? '', email: payload.email ?? '' }
      : null;
    next();
  } catch (error) {
    logger.warn({ err: (error as Error).message }, '[payment-service] token verification failed');
    req.user = null;
    next();
  }
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!req.user?.userId) {
    res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    return;
  }
  next();
}

export function requireRoles(...roles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user?.userId || !roles.includes(req.user.role)) {
      res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Insufficient permissions' } });
      return;
    }
    next();
  };
}
