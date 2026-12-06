import { Router } from 'express';
import { gymController } from '../controllers/gym.controller';
import { planController } from '../controllers/plan.controller';
import { affiliationController } from '../controllers/affiliation.controller';
import { reviewController } from '../controllers/review.controller';
import { collaborationController } from '../controllers/collaboration.controller';
import { publicPartnerController } from '../controllers/public-partner.controller';
import { asyncHandler } from '../middleware/asyncHandler';
import { extractUser } from '../middleware/auth.middleware';

const router = Router();

// Công khai — chỉ trả gym APPROVED / gói ACTIVE / huấn luyện viên ACTIVE+PUBLIC.
// Route cụ thể PHẢI đứng trước /gyms/:id để "search" và "brand-options" không bị khớp thành :id.
router.get('/gyms', asyncHandler(gymController.listPublic));
router.post('/gyms/search', asyncHandler(gymController.searchPublic));
router.get('/gyms/brand-options', asyncHandler(gymController.listBrandOptions));
router.get('/gyms/:id', asyncHandler(gymController.getPublicById));
router.get('/gyms/:gymId/plans', asyncHandler(planController.listPublic));
router.get('/gyms/:gymId/trainers', asyncHandler(affiliationController.listPublic));
// extractUser (không bao giờ requireAuth): danh sách vẫn công khai; người đã đăng nhập chỉ được thêm `isMine` trên đánh
// giá của chính mình (B45).
router.get('/gyms/:gymId/reviews', extractUser, asyncHandler(reviewController.listForGym));

// Các gym mà một huấn luyện viên có thỏa thuận chia doanh thu đã được chấp nhận — nuôi ô chọn "bạn tập ở đâu?" trong
// luồng
// thuê PT của client (plan §1.2/C2).
router.get('/pt/:ptUserId/gyms', asyncHandler(collaborationController.listAcceptedGymsForPt));

// Phase 3 — người nhận thư mời đối tác chưa có tài khoản, không thể xác thực.
router.get('/partner-invitations/:token', asyncHandler(publicPartnerController.previewInvitation));
router.post('/partner-invitations/:token/accept', asyncHandler(publicPartnerController.acceptInvitation));

export default router;
