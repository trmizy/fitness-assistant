/**
 * GET /admin/payments/obligations (CHỈ ĐỌC).
 *
 * Gateway đã giới hạn /admin/payments/* cho ADMIN; router này cũng tự kiểm tra độc lập (cổng của payment-service với tới được mà không qua gateway), và trả 403 cho người khác. Không có route ghi và báo cáo được dựng trong
 * transaction READ ONLY (xem admin-obligations.service.ts).
 *
 * Query: `limit` (1-200, mặc định 50) giới hạn mỗi danh sách; `staleMinutes` (mặc định 30) là tuổi mà sau đó một khoản PAID chưa từng được kích hoạt được liệt kê.
 */
import { Router, Request, Response } from 'express';
import { logger } from '@gym-coach/shared';
import { extractUser, requireAuth, requireRoles } from '../middleware/auth.middleware';
import { buildObligationsReport, clampLimit, clampStaleMinutes } from '../services/admin-obligations.service';

const router = Router();
router.use(extractUser, requireAuth, requireRoles('ADMIN'));

router.get('/', async (req: Request, res: Response) => {
  try {
    const report = await buildObligationsReport({
      limit: clampLimit(req.query.limit),
      staleMinutes: clampStaleMinutes(req.query.staleMinutes),
    });
    res.json({ success: true, data: report });
  } catch (err) {
    logger.error({ err: (err as Error).message }, '[payment-service] obligations report failed');
    res.status(500).json({ success: false, error: { code: 'OBLIGATIONS_REPORT_FAILED', message: 'Không tạo được báo cáo đối soát.' } });
  }
});

export default router;
