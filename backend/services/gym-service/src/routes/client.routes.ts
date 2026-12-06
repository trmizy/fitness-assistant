import { Router } from 'express';
import { evidenceUploadController } from '../controllers/evidence-upload.controller';
import { extractUser, requireAuth, requireRoles } from '../middleware/auth.middleware';
import { membershipController } from '../controllers/membership.controller';
import { checkinController } from '../controllers/checkin.controller';
import { reviewController } from '../controllers/review.controller';
import { complaintCaseController } from '../controllers/complaint-case.controller';
import { complaintController } from '../controllers/complaint.controller';
import { complaintPhotoController } from '../controllers/complaint-photo.controller';
import { asyncHandler } from '../middleware/asyncHandler';

const router = Router();

// Router này mount ở '/' trong app.ts (các route không chung một tiền tố), nên cổng xác thực/vai trò được gắn từng
// route
// thay vì router.use() chung — use() chung trên router mount ở '/' sẽ chặn mọi đường dẫn của app (kể cả /admin/*, /owner/*)
// trước khi Express kịp tới các router khác.
const gate = [extractUser, requireAuth, requireRoles('CUSTOMER', 'PT')];

// Mua lần đầu tại gym này.
router.post('/gyms/:gymId/memberships', ...gate, asyncHandler(membershipController.purchase));

// Thanh toán lại một membership PENDING_PAYMENT có sẵn (tách khỏi route mua lần đầu ở trên — xem plan §2.3 vì sao
// hai việc này không được gộp chung một endpoint).
router.post('/me/gym-memberships/:id/pay', ...gate, asyncHandler(membershipController.pay));

// Bỏ một membership PENDING_PAYMENT bị kẹt để client không bị khoá không mua được gói khác ở cùng gym
// (unique index membership đang mở chặn lần mua thứ hai khi còn một cái PENDING_PAYMENT).
router.post('/me/gym-memberships/:id/cancel', ...gate, asyncHandler(membershipController.cancel));

// Client tự hủy membership ACTIVE của mình — mất phần chưa dùng, không hoàn tiền (money-flow plan §2.4). Hoàn tiền theo
// tỷ lệ
// nay là hành động ngoại lệ chỉ admin: xem POST /admin/gym-memberships/:id/refund trong admin.routes.ts.
router.post('/me/gym-memberships/:id/cancel-membership', ...gate, asyncHandler(membershipController.cancelActive));

// A4: client đã có membership ACTIVE ở gym khác chưa? UI gọi route này trước bước xác nhận mua cuối cùng để hiện cảnh
// báo.
router.get('/gyms/:gymId/membership-warnings', ...gate, asyncHandler(membershipController.warnOtherActiveMemberships));

router.get('/me/gym-memberships', ...gate, asyncHandler(membershipController.listForClient));
router.get('/me/gym-memberships/:id', ...gate, asyncHandler(membershipController.getForClient));

// Phase 4: hội viên quét QR ở quầy của gym để tự ghi lượt đến.
router.post('/me/gym-checkins', ...gate, asyncHandler(checkinController.checkInByScan));
router.get('/me/gym-checkins', ...gate, asyncHandler(checkinController.listForClient));

// Phase 2 / P2.2: PT quét QR của chi nhánh để vào (D16/D17). Cố ý tách route khỏi route của hội viên (Q-C): CHỈ vai trò
// PT,
// không đụng membership/lượt đến, không liên quan tiền.
router.post(
  '/me/pt-gym-checkins',
  extractUser,
  requireAuth,
  requireRoles('PT'),
  asyncHandler(checkinController.ptCheckInByScan),
);

// Phase 4: đánh giá gym (chỉ hội viên đã thanh toán mới viết được; mỗi client một đánh giá cho mỗi gym).
router.post('/gyms/:gymId/reviews', ...gate, asyncHandler(reviewController.submit));
router.delete('/gyms/:gymId/reviews', ...gate, asyncHandler(reviewController.remove));

// GYM_MANAGEMENT master spec, Phase 5 — "Báo cáo vấn đề". Cố ý tách khỏi đánh giá: riêng tư (chỉ Gymini thấy), không
// chấm sao,
// chỉ cho người có membership đang hiệu lực hoặc vừa hết hạn gần đây (xem doc của complaintService.submitAsMember về
// khoảng thời gian chính xác).
router.post('/gyms/:gymId/complaints', ...gate, asyncHandler(complaintController.submitAsMember));
router.get('/me/complaints', ...gate, asyncHandler(complaintController.listMine));
router.post('/complaint-photos', ...gate, complaintPhotoController.uploadMiddleware, asyncHandler(complaintPhotoController.upload));
// Luồng chạy được trên Lambda (không ghi đĩa): presign -> POST thẳng S3 -> confirm; xem qua link ngắn hạn.
router.post('/complaint-photos/presign', ...gate, asyncHandler(evidenceUploadController.complaintPresign));
router.post('/complaint-photos/confirm', ...gate, asyncHandler(evidenceUploadController.complaintConfirm));
router.get('/complaint-photos/:token/url', ...gate, asyncHandler(evidenceUploadController.complaintPhotoUrl));
router.get('/complaint-photos/:token', ...gate, asyncHandler(complaintPhotoController.serve));

// Dispute V2.1 Slice 3: người báo cáo xem case khiếu nại của chính mình. Case không phải do user này gửi thì trả 404.
router.get('/me/complaint-cases', ...gate, asyncHandler(complaintCaseController.listMine));
router.get('/me/complaint-cases/:id', ...gate, asyncHandler(complaintCaseController.detailMine));
router.post('/me/complaint-cases/:id/statements', ...gate, asyncHandler(complaintCaseController.statementMine));
router.post('/me/complaint-cases/:id/appeal', ...gate, asyncHandler(complaintCaseController.appealMine));
router.post('/me/complaint-cases/:id/evidence', ...gate, asyncHandler(complaintCaseController.evidenceMine));

export default router;
