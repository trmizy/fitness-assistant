import { Router } from 'express';
import { extractUser, requireAuth, requireRoles } from '../middleware/auth.middleware';
import { affiliationController } from '../controllers/affiliation.controller';
import { collaborationController } from '../controllers/collaboration.controller';
import { asyncHandler } from '../middleware/asyncHandler';
import { requireOperationalAccessForOwners } from '../middleware/operational-access.middleware';
import { requirePartnerOwnerForOwners } from '../middleware/partner-context.middleware';

const router = Router();

// Mount ở '/' trong app.ts — xem client.routes.ts để biết vì sao cổng được gắn từng route.
const gate = [extractUser, requireAuth, requireRoles('PT')];

router.get('/pt/gym-invitations', ...gate, asyncHandler(affiliationController.listInvitations));
router.patch('/pt/gym-invitations/:id', ...gate, asyncHandler(affiliationController.respond));
router.get('/pt/gym-affiliations', ...gate, asyncHandler(affiliationController.listAffiliations));

// Phía PT khởi xướng đàm phán chia doanh thu (plan §1.2). Phía chủ gym nằm trong owner.routes.ts dưới /owner — cùng
// collaborationController, khác người thao tác.
router.post('/gyms/:gymId/collaborations', ...gate, asyncHandler(collaborationController.proposeAsPt));
router.patch('/collaborations/:id', ...gate, asyncHandler(collaborationController.respondAsPt));
router.delete('/collaborations/:id', ...gate, asyncHandler(collaborationController.terminateAsPt));

// Một URL dùng chung cho cả hai vai trò thay vì nhân đôi dưới /owner (sẽ cho GYM_OWNER một đường KHÁC,
// /owner/me/collaborations —
// không phải thứ gateway/plan mong đợi). Đặt ở đây vì router này mount ở '/', cùng lý do với cổng của client.routes.ts.
router.get(
  '/me/collaborations',
  extractUser,
  requireAuth,
  requireRoles('PT', 'GYM_OWNER'),
  // Nhánh GYM_OWNER của route dùng chung này nằm NGOÀI /owner nên không đi qua cổng vận hành ở
  // owner.routes.ts — phải tự đi qua nó, nếu không một ứng viên (JWT role GYM_OWNER) đọc được
  // danh sách đề xuất cộng tác PT. PT đi tiếp như cũ.
  asyncHandler(requireOperationalAccessForOwners),
  // Qua cổng vận hành chưa đủ: controller trả thoả thuận (tỷ lệ chia doanh thu) của MỌI chi nhánh
  // thuộc đối tác — "tiền và người thì chỉ chủ sở hữu". Thiếu dòng này thì một MANAGER đọc được
  // hết qua đây dù `GET /owner/collaborations` (owner.routes.ts) đã chặn họ.
  requirePartnerOwnerForOwners,
  asyncHandler(collaborationController.listMine),
);

export default router;
