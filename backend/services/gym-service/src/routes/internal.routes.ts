import { Router } from 'express';
import { serviceSecretMiddleware } from '../middleware/serviceSecret.middleware';
import { internalController } from '../controllers/internal.controller';
import { collaborationController } from '../controllers/collaboration.controller';
import { asyncHandler } from '../middleware/asyncHandler';
import { assertRefundNotBypassingCase } from '../services/complaint-case/refund-guard';
import internalMembershipRoutes from './internal-memberships.routes';
import internalStatusRoutes from './internal-status.routes';
import { createInternalDisputeEvidenceRoutes } from './internal-dispute-evidence.routes';
import { internalDisputeEvidenceRepository } from '../repositories/internal-dispute-evidence.repository';
import { withdrawalRecipientsForGym } from '../services/withdrawal-recipients.service';

const router = Router();
// Mọi route /internal chỉ dành cho service nội bộ: bắt buộc header x-service-secret hợp lệ (gateway không proxy
// /internal ra ngoài).
router.use(serviceSecretMiddleware);

// Idempotent — internal.controller kiểm giao dịch thanh toán (§1.8) trước khi thay đổi dữ liệu.
router.post('/gym-memberships/:id/activate', asyncHandler(internalController.activate));
router.post('/gym-memberships/:id/cancel-after-refund', asyncHandler(internalController.cancelAfterRefund));
// E6 / F2: payment-service hỏi route này TRƯỚC khi POST /admin/payments/:id/refund ghi bất cứ thứ gì. CHỈ ĐỌC (dùng
// POST chỉ để đi
// chung helper gọi service): 200 {allowed:true}, hoặc 409 của refund-guard.ts (GYM_CASE_OPEN /
// GYM_CASE_DECISION_EXISTS). Lỗi khác là 5xx và
// payment-service hiểu là "từ chối" (fail-closed).
router.post(
  '/gym-memberships/:id/refund-guard',
  asyncHandler(async (req, res) => {
    try {
      await assertRefundNotBypassingCase(String(req.params.id));
      res.json({ success: true, data: { allowed: true } });
    } catch (e: any) {
      if (e?.status === 409 && typeof e?.code === 'string') {
        res.status(409).json({ success: false, error: { code: e.code, message: e.message, ...(e.details === undefined ? {} : { details: e.details }) } });
        return;
      }
      throw e;
    }
  }),
);

// Gym Owner handoff mục 3: payment-service hỏi ai cần được báo (chuông) khi có quyết định rút tiền của GYM. CHỈ ĐỌC
// (dùng POST chỉ để đi chung
// helper với refund-guard). 200 { userIds, gymName }, 404 nếu chi nhánh không tồn tại. userIds = chủ chi nhánh + các
// tài khoản OWNER ACTIVE của partner.
router.post(
  '/gyms/:gymId/withdrawal-recipients',
  asyncHandler(async (req, res) => {
    const out = await withdrawalRecipientsForGym(String(req.params.gymId));
    if (!out) {
      res.status(404).json({ success: false, error: { code: 'GYM_NOT_FOUND', message: 'Gym not found' } });
      return;
    }
    res.json({ success: true, data: out });
  }),
);

// user-service lấy bảng tỷ lệ đã đóng băng của hợp đồng PT-qua-gym tại thời điểm ký (plan §1.4). 404
// (NO_ACTIVE_COLLABORATION)
// nghĩa là caller phải tự trả 400 của nó — endpoint này không bao giờ tự bịa bảng tỷ lệ.
router.get('/collaborations/active', asyncHandler(collaborationController.internalActiveRates));

// Phase 3 / P3.1: tra cứu membership chỉ đọc (file riêng, đã nằm sau secret của router.use ở trên).
router.use(internalMembershipRoutes);
// FH-4: các dữ kiện trạng thái chỉ đọc (file riêng, đã nằm sau secret ở trên).
router.use(internalStatusRoutes);
// Dispute Case slice 2 / S2.3: bằng chứng check-in của PT / hội viên, chỉ đọc (đã nằm sau secret ở trên).
router.use(createInternalDisputeEvidenceRoutes(internalDisputeEvidenceRepository));

export default router;
