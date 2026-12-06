import { Router } from 'express';
import { asyncHandler } from '../middleware/asyncHandler';
import { internalStatusController } from '../controllers/internal-status.controller';

/**
 * FH-4 — dữ kiện trạng thái membership chỉ đọc cho payment-service. Mount từ internal.routes.ts SAU
 * serviceSecretMiddleware,
 * nên mọi route cần service secret. Không bao giờ thay đổi dữ liệu.
 */
const router = Router();
router.get('/gym-memberships/by-transaction/:txnId', asyncHandler(internalStatusController.byTransaction));
router.post('/gym-memberships/status', asyncHandler(internalStatusController.batchStatus));
export default router;
