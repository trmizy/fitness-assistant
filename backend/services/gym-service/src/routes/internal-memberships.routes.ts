import { Router } from 'express';
import { asyncHandler } from '../middleware/asyncHandler';
import { membershipEligibilityController } from '../controllers/membership-eligibility.controller';

/**
 * Phase 3 / P3.1 — tra cứu membership chỉ đọc cho service khác. Mount từ internal.routes.ts SAU
 * serviceSecretMiddleware,
 * nên mọi route ở đây cần service secret. Không bao giờ thay đổi dữ liệu.
 */
const router = Router();

// GET /internal/clients/:clientId/active-memberships?gymId=... | ?brandId=...   (không có cả hai = mọi brand)
router.get('/clients/:clientId/active-memberships', asyncHandler(membershipEligibilityController.activeMemberships));
// GET /internal/clients/:clientId/active-gyms -> { gymIds } (user-service pt-discovery gọi route này)
router.get('/clients/:clientId/active-gyms', asyncHandler(membershipEligibilityController.activeGyms));

export default router;
