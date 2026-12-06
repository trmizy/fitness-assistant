import { Router, Request, Response } from 'express';
import { logger } from '@gym-coach/shared';
import { extractUser, requireAuth, requireRoles } from '../middleware/auth.middleware';
import {
  adminGatewayReconciliationService,
  gatewayReconciliationQuerySchema,
  GatewayWindowError,
} from '../services/admin-gateway-reconciliation.service';
import { vnpayL3QuerySchema, vnpayQueryReconcileService, L3_MAX_WINDOW_DAYS } from '../services/vnpay-query-reconcile';

/**
 * GET /admin/payments/gateway-reconciliation?from&to (L2). CHỈ ĐỌC, chỉ ADMIN (cùng chuỗi auth như admin.routes.ts). Mount trong app.ts TRƯỚC `app.use('/admin/payments', adminRoutes)` để không route '/:id/...' nào che được.
 * Chỉ so giao dịch của Gymini với các event cổng mà chính Gymini đã lưu (không phải file settlement của cổng). Body lỗi: { error, code }.
 */
const router = Router();
router.use(extractUser, requireAuth, requireRoles('ADMIN'));

router.get('/', async (req: Request, res: Response) => {
  const parsed = gatewayReconciliationQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Tham số truy vấn không hợp lệ.', code: 'INVALID_QUERY' });
  }
  try {
    return res.json(await adminGatewayReconciliationService.report(parsed.data));
  } catch (err) {
    if (err instanceof GatewayWindowError) {
      return res.status(400).json({ error: 'Khoảng thời gian không hợp lệ (from phải trước to, tối đa 92 ngày).', code: 'INVALID_QUERY' });
    }
    logger.error({ err: (err as Error).message }, '[payment-service] admin gateway reconciliation failed');
    return res.status(500).json({ error: 'Không tải được đối chiếu cổng.', code: 'GATEWAY_RECONCILIATION_FAILED' });
  }
});

/**
 * GET /admin/payments/gateway-reconciliation/l3?from&to (L3, chỉ VNPAY). CHỈ ĐỌC (một GET: không bao giờ đổi gì ở Gymini). Hỏi chính API tra cứu giao dịch của VNPay về tối đa 50 giao dịch VNPAY của Gymini trong cửa sổ
 * (mặc định 7 ngày gần nhất, tối đa 31 ngày), từng cái một. Không có thông tin xác thực VNPay thì trả 200 { configured: false } và không gọi gì.
 */
router.get('/l3', async (req: Request, res: Response) => {
  const parsed = vnpayL3QuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Tham số truy vấn không hợp lệ.', code: 'INVALID_QUERY' });
  }
  try {
    res.set('Cache-Control', 'no-store');
    return res.json(await vnpayQueryReconcileService.run(parsed.data));
  } catch (err) {
    if (err instanceof GatewayWindowError) {
      return res.status(400).json({ error: `Khoảng thời gian không hợp lệ (from phải trước to, tối đa ${L3_MAX_WINDOW_DAYS} ngày).`, code: 'INVALID_QUERY' });
    }
    logger.error({ err: (err as Error).message }, '[payment-service] admin VNPay L3 reconciliation failed');
    return res.status(500).json({ error: 'Không đối chiếu được trực tiếp với VNPay.', code: 'VNPAY_L3_FAILED' });
  }
});

export default router;
