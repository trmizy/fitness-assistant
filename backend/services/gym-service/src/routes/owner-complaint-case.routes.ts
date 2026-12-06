import { Router } from 'express';
import { extractUser, requireAuth, requireRoles } from '../middleware/auth.middleware';
import { resolvePartnerContext } from '../middleware/partner-context.middleware';
import { requireOperationalAccess } from '../middleware/operational-access.middleware';
import { asyncHandler } from '../middleware/asyncHandler';
import { complaintCaseController } from '../controllers/complaint-case.controller';

/**
 * C10 — phía Gym của case khiếu nại gym: chỉ được đọc những gì được phép và cung cấp BẰNG CHỨNG và GIẢI TRÌNH cho chi
 * nhánh của mình, không gì khác.
 * Mount ở /owner/complaint-cases TRƯỚC router /owner chung (app.ts) để bề mặt hẹp này không phụ thuộc danh mục quyền
 * partner: cố ý không có
 * route nào ở đây quyết định, duyệt, thực thi, kháng nghị hay đọc phần điều tra. Service kiểm lại phạm vi chi nhánh ở
 * mỗi lần gọi
 * (chủ gym, hoặc QUẢN LÝ có chi nhánh đó trong phạm vi; lễ tân và kế toán không thấy gì).
 */
const router = Router();
router.use(extractUser, requireAuth, requireRoles('GYM_OWNER'), resolvePartnerContext, requireOperationalAccess);
router.get('/', asyncHandler(complaintCaseController.gymList));
router.get('/:id', asyncHandler(complaintCaseController.gymDetail));
router.post('/:id/explanations', asyncHandler(complaintCaseController.gymExplain));
router.post('/:id/evidence', asyncHandler(complaintCaseController.gymEvidence));
export default router;
