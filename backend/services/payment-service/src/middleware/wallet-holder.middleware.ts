import type { NextFunction, Request, Response } from 'express';

/**
 * `/me/wallet` và `/me/withdrawals` là ví CLIENT (người mua), hoặc việc rút thu nhập của PT. Tài khoản GYM_OWNER chưa từng có ví riêng ở đây (ví chi nhánh thuộc GYM và đi qua proxy đã xác minh chủ sở hữu của gym-service), vậy mà mọi vai trò đã xác thực
 * từng bị map sang một ví CLIENT, nên một lần đăng nhập gym-owner lặng lẽ bị tạo ví CLIENT rỗng và thông báo trỏ tới /client/wallet (quyết định của chủ dự án).
 *
 * Allowlist, fail-closed: chỉ hai vai trò có thể giữ ví như vậy mới qua. Một người vừa là PT vừa là client là MỘT user auth với role `PT` (Role của auth-service = CUSTOMER | PT | ADMIN | GYM_OWNER; payload JWT/verify mang đúng một giá trị đó),
 * nên PT giữ cả ví CLIENT (GET /me/wallet) lẫn luồng thu nhập PT. Chỉ áp cho các route ví /me, KHÔNG phải requireRoles toàn gateway.
 */
export const WALLET_HOLDER_ROLES: readonly string[] = ['CUSTOMER', 'PT'];

export function canHoldClientWallet(role: unknown): boolean {
  return typeof role === 'string' && WALLET_HOLDER_ROLES.includes(role);
}

export function requireWalletHolderRole(req: Request, res: Response, next: NextFunction): void {
  if (!canHoldClientWallet(req.user?.role)) {
    res.status(403).json({
      success: false,
      error: { code: 'WALLET_ROLE_NOT_SUPPORTED', message: 'Loại tài khoản này không có ví khách hàng.' },
    });
    return;
  }
  next();
}
