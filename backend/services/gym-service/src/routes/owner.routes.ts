import { Router } from 'express';
import { evidenceUploadController } from '../controllers/evidence-upload.controller';
import { extractUser, requireAuth, requireRoles } from '../middleware/auth.middleware';
import { resolvePartnerContext, requirePartnerOwner, requirePermission, principalId } from '../middleware/partner-context.middleware';
import { withdrawalsFor } from '../services/staff-views';
import { requireOperationalAccess, requirePartnerAccountOrLegacy } from '../middleware/operational-access.middleware';
import applicationRoutes from './application.routes';
import { partnerGuard } from '../services/partner-guard.service';
import { gymController } from '../controllers/gym.controller';
import { gymDraftController } from '../controllers/gym-draft.controller';
import { gymHoursController } from '../controllers/gym-hours.controller';
import { gymPhotoController } from '../controllers/gym-photo.controller';
import { gymBranchDocumentController } from '../controllers/gym-branch-document.controller';
import { branchDocumentPhotoController } from '../controllers/branch-document-photo.controller';
import { gymBranchReviewController } from '../controllers/gym-branch-review.controller';
import { brandController } from '../controllers/brand.controller';
import { planController } from '../controllers/plan.controller';
import { membershipController } from '../controllers/membership.controller';
import { affiliationController } from '../controllers/affiliation.controller';
import { checkinController } from '../controllers/checkin.controller';
import { gymStatsController } from '../controllers/gym-stats.controller';
import { gymAnalyticsController } from '../controllers/gym-analytics.controller';
import { assistedCheckinController } from '../controllers/assisted-checkin.controller';
import { noStorePrivate } from '../middleware/no-store.middleware';
import { financeController } from '../controllers/finance.controller';
import { collaborationController } from '../controllers/collaboration.controller';
import { paymentClient } from '../clients/payment.client';
import { PayoutAccountRequiredError, resolveRegisteredPayoutInfo } from '../services/withdrawal-payout.service';
import { gymService } from '../services/gym.service';
import { asyncHandler } from '../middleware/asyncHandler';
import { validateBody } from '../middleware/validate.middleware';
import { brandCreateSchema, brandUpdateSchema } from '../schemas/brand.schemas';
import { gymQuickCreateSchema, gymUpdateSchema, gymOperationalStatusSchema, gymDraftUpdateSchema } from '../schemas/gym.schemas';
import { sendUploadRouteRetired } from '../services/client-compat.service';
import { planCreateSchema, planUpdateSchema } from '../schemas/plan.schemas';
import { affiliationInviteSchema } from '../schemas/affiliation.schemas';
import { onboardingController } from '../controllers/onboarding.controller';
import { ownerPartnerController } from '../controllers/owner-partner.controller';
import { ownerAmenityRouter, ownerListingRouter } from './owner-listing.routes';

const router = Router();
// requireRoles('GYM_OWNER') vẫn là cổng vào duy nhất ở tầng xác thực — mọi tài khoản đối
// tác (chủ sở hữu lẫn quản lý) đều mang đúng vai trò đó. resolvePartnerContext mới là chỗ
// phân biệt hai cấp quyền BÊN TRONG một đối tác.
router.use(extractUser, requireAuth, requireRoles('GYM_OWNER'), resolvePartnerContext);

// ── VÙNG ỨNG VIÊN — mount TRƯỚC cổng vận hành bên dưới ─────────────────────────
// Hai vùng này là thứ DUY NHẤT một tài khoản chưa được duyệt dùng được. Tự chặn chính mình thì
// không ai hoàn tất được hồ sơ / trình thiết lập.
//
// Hồ sơ đối tác tự đăng ký (GYM_PARTNER_SELF_ONBOARDING_SPEC.md): status + bootstrap dùng được cả
// khi chưa có tài khoản đối tác; phần còn lại tự đòi tài khoản OWNER (xem application.routes.ts).
router.use('/application', applicationRoutes);

// ── Phase 3: trình thiết lập lần đầu ─────────────────────────────────────────
// Đọc/ghi CHÍNH tài khoản đối tác của người gọi → cần có tài khoản (hoặc là chủ gym cũ chứng
// minh được). Trước đây ngữ cảnh không-account được coi như "đã xong hết".
router.get('/onboarding/status', requirePartnerAccountOrLegacy, asyncHandler(onboardingController.status));
router.patch('/onboarding/contact', requirePartnerAccountOrLegacy, asyncHandler(onboardingController.submitContact));
router.post('/onboarding/brand', requirePartnerAccountOrLegacy, asyncHandler(onboardingController.submitBrand));
router.patch('/onboarding/payout', requirePartnerAccountOrLegacy, asyncHandler(onboardingController.submitPayout));
router.post('/onboarding/terms', requirePartnerAccountOrLegacy, asyncHandler(onboardingController.submitTerms));

// ── CỔNG VẬN HÀNH — cho phép dương tính, mặc định từ chối ──────────────────────
// Mọi route /owner khác nằm SAU điểm này: chỉ qua được khi partner ACTIVE + VERIFIED + account
// ACTIVE + onboarding xong (hoặc chủ gym cũ chứng minh được). Xem partner-access.policy.ts.
router.use(requireOperationalAccess);

// Phase 3 mục 3.2 — chủ sở hữu tự mời/thu hồi quản lý chi nhánh, không cần admin.
router.get('/partner-accounts', requirePartnerOwner, asyncHandler(ownerPartnerController.listAccounts));
router.delete('/partner-accounts/:accountId', requirePartnerOwner, asyncHandler(ownerPartnerController.revokeAccount));
router.get('/partner-invitations', requirePartnerOwner, asyncHandler(ownerPartnerController.listInvitations));
router.post('/partner-invitations', requirePartnerOwner, asyncHandler(ownerPartnerController.inviteManager));
router.post('/partner-invitations/:id/resend', requirePartnerOwner, asyncHandler(ownerPartnerController.resendInvitation));
router.delete('/partner-invitations/:id', requirePartnerOwner, asyncHandler(ownerPartnerController.revokeInvitation));

// ── Ma trận quyền (Phase 1, mục 1.4) ────────────────────────────────────────
// Ranh giới một câu: **tiền và người thì chỉ chủ sở hữu**.
//
//   requirePartnerOwner  → rút tiền, mời/thu hồi người, cộng tác PT, thương hiệu,
//                          tạo/sửa chi nhánh, ghi gói (gói là brand-wide nên không
//                          giới hạn theo chi nhánh được — đã chốt: chỉ chủ sở hữu sửa)
//   requirePermission(...) → D15: danh mục quyền theo vai trò (partner-permissions.ts), mặc định từ chối,
//                          kèm phạm vi chi nhánh (gymParam). MỌI route đọc/ghi dưới đây đều phải có một trong
//                          hai cổng này — kiểm thử partner-staff-roles.matrix duyệt cây route để chứng minh.

// Chuỗi: một chủ sở hữu, nhiều chi nhánh (các Gym bên dưới có brandId). Tùy chọn — chủ gym không tạo brand
// vẫn tạo gym đơn lẻ như trước.
router.post('/brands', requirePartnerOwner, validateBody(brandCreateSchema), asyncHandler(brandController.create));
router.get('/brands', requirePermission('brand.view'), asyncHandler(brandController.listOwned));
router.get('/brands/:id', requirePermission('brand.view'), asyncHandler(brandController.getOwnedById));
router.patch('/brands/:id', requirePartnerOwner, validateBody(brandUpdateSchema), asyncHandler(brandController.update));

// Quyền sở hữu được kiểm theo từng dòng bên trong mỗi hàm service (gymService.getOwnedGym) —
// requireRoles('GYM_OWNER') chỉ chứng minh người gọi là MỘT chủ gym, chưa chứng minh họ sở hữu gym NÀY.
router.post('/gyms', requirePartnerOwner, validateBody(gymQuickCreateSchema), asyncHandler(gymController.createOwned));
// GYM_BRANCH_FORM_SPEC.md, Phase 1 — khung wizard "Thêm chi nhánh". requirePartnerOwner là cùng cổng §95.2 như route ở
// trên:
// QUẢN LÝ không tạo/sửa được chi nhánh, dù là bản nháp. Bản nháp cố ý nhận GIÁ TRỊ dở dang, chưa kiểm hợp lệ (xem doc
// của
// gym-draft.service.ts; kiểm đầy đủ một lần khi nộp) — nhưng KHOÁ thì chặt (gymDraftUpdateSchema): wizard không ghi
// được cột không thuộc nó.
router.post('/gyms/draft', requirePartnerOwner, asyncHandler(gymDraftController.create));
router.patch('/gyms/:id/draft', requirePartnerOwner, validateBody(gymDraftUpdateSchema), asyncHandler(gymDraftController.update));
router.post('/gyms/:id/submit', requirePartnerOwner, asyncHandler(gymDraftController.submit));
// GYM_BRANCH_FORM_SPEC.md, Phase 2 — bước 3 "Giờ mở cửa". §74: sửa tự do dù chi nhánh đang DRAFT hay đã APPROVED, nên
// không
// nằm dưới /draft như các route mới khác. N15C-05: ĐỌC giờ là xem chi nhánh (cùng cổng với GET /gyms/:id) — quản lý/lễ
// tân/kế toán
// được gán chi nhánh cần nó để hiện trạng thái "đang mở/đã đóng"; GHI giờ vẫn chỉ chủ sở hữu (bên dưới).
router.get('/gyms/:id/hours', requirePermission('branch.view', { gymParam: 'id' }), asyncHandler(gymHoursController.get));
router.put('/gyms/:id/hours', requirePartnerOwner, asyncHandler(gymHoursController.set));
// GYM_BRANCH_FORM_SPEC.md, Phase 3 — bước 5 "Ảnh". Listing Management B1: các route GHI ảnh lên đĩa đã bị gỡ với MỌI
// trạng thái gym —
// trả 410 UPLOAD_ROUTE_RETIRED, trả lời trước khi middleware upload nào chạy, nên không có gì được ghi ra đĩa công khai
// (ảnh STAGED không bao giờ được nằm ở đó). Đọc danh sách ảnh của chính chủ gym vẫn giữ.
const retiredPhotoWrite = asyncHandler(async (req, res) => sendUploadRouteRetired(req, res));
router.get('/gyms/:id/photos', requirePartnerOwner, asyncHandler(gymPhotoController.list));
router.post('/gyms/:id/photos', requirePartnerOwner, retiredPhotoWrite);
router.put('/gyms/:id/photos/reorder', requirePartnerOwner, retiredPhotoWrite);
router.patch('/gyms/:id/photos/:photoId/cover', requirePartnerOwner, retiredPhotoWrite);
router.delete('/gyms/:id/photos/:photoId', requirePartnerOwner, retiredPhotoWrite);
// GYM_BRANCH_FORM_SPEC.md, Phase 3 — bước 6 "Xác minh" (chỉ cấp chi nhánh, §95.4).
router.get('/gyms/:id/branch-documents', requirePartnerOwner, asyncHandler(gymBranchDocumentController.list));
router.post(
  '/gyms/:id/branch-documents/:docType',
  requirePartnerOwner,
  branchDocumentPhotoController.uploadMiddleware,
  asyncHandler(gymBranchDocumentController.attach),
);
router.get('/branch-documents/:token', requirePartnerOwner, asyncHandler(branchDocumentPhotoController.serve));
// Luồng chạy được trên Lambda (không ghi đĩa): presign -> POST thẳng S3 -> confirm (đính kèm luôn); xem qua link ngắn
// hạn.
router.post('/gyms/:id/branch-documents/:docType/presign', requirePartnerOwner, asyncHandler(evidenceUploadController.branchDocumentPresign));
router.post('/gyms/:id/branch-documents/:docType/confirm', requirePartnerOwner, asyncHandler(evidenceUploadController.branchDocumentConfirm));
router.get('/branch-documents/:token/url', requirePartnerOwner, asyncHandler(evidenceUploadController.branchDocumentUrl));
// GYM_BRANCH_FORM_SPEC.md, Phase 4 — banner "vòng sửa lỗi" của wizard đọc route này để hiện các nhóm admin đã đánh dấu,
// chủ gym biết chính xác cần xem lại gì trước khi nộp lại.
router.get('/gyms/:id/review-issues', requirePartnerOwner, asyncHandler(gymBranchReviewController.listOpenForOwner));
// Listing Management B2: quy trình tin đăng chi nhánh (bản sửa, xem trước, tải ảnh) và danh mục tiện ích / đề xuất.
// Chỉ OWNER (QUẢN LÝ nhận 403 từ requirePartnerOwner); quyền sở hữu chi nhánh được kiểm theo từng request.
router.use('/gyms/:id/listing', requirePartnerOwner, ownerListingRouter);
router.use('/amenities', requirePartnerOwner, ownerAmenityRouter);
router.get('/gyms', requirePermission('branch.view'), asyncHandler(gymController.listOwned));
router.get('/gyms/:id', requirePermission('branch.view', { gymParam: 'id' }), asyncHandler(gymController.getOwnedById));
router.patch('/gyms/:id', requirePartnerOwner, validateBody(gymUpdateSchema), asyncHandler(gymController.updateOwned));

// Vòng 4 / Phase C3 — the owner's own open/close switch, separate from admin moderation.
// Quản lý chi nhánh được TẠM đóng cửa / mở lại đúng chi nhánh mình phụ trách (requireGymScope).
// Đóng cửa VĨNH VIỄN thì chỉ chủ sở hữu: route này nhận cả ba trạng thái đích nên không gắn
// requirePartnerOwner được — luật theo trạng thái đích nằm trong gymService.setOperationalStatus
// (403 OWNER_ROLE_REQUIRED), kèm việc ghi lại ai đã đóng (`closedBy`).
router.patch('/gyms/:id/operational-status', requirePermission('branch.status.temporary', { gymParam: 'id' }), validateBody(gymOperationalStatusSchema), asyncHandler(gymController.setOperationalStatus));
// GYM_BRANCH_FORM_SPEC.md, Phase 5 — hiện trước khi xác nhận đóng vĩnh viễn (§9 của GYM_BRANCH_FORM_API_GAPS.md).
// requirePartnerOwner:
// đóng vĩnh viễn nay chỉ dành cho OWNER nên không ai khác cần mở màn này — và nó trả số dư ví của chi nhánh cùng số
// cộng tác PT,
// cả hai đều thuộc phía chỉ-chủ-sở-hữu trong ma trận ở trên.
router.get('/gyms/:id/closure-impact', requirePartnerOwner, asyncHandler(gymController.closureImpact));

// D15: kế toán ĐỌC được ví của chi nhánh trong phạm vi (không có route ghi nào cho vai trò này).
router.get('/gyms/:gymId/wallet', requirePermission('finance.wallet.view', { gymParam: 'gymId' }), asyncHandler(async (req, res) => {
  try {
    const ownerId = principalId(req);
    const gym = await gymService.getOwnedGym(req.params.gymId, ownerId);
    const wallet = await paymentClient.getWallet('GYM', gym.id);
    res.json({ success: true, data: wallet });
  } catch (e: any) {
    res.status(e.status || 500).json({ success: false, error: { message: e.message } });
  }
}));

// D15b: kế toán đọc TỔNG hoa hồng PT theo kỳ (không theo PT, không tỷ lệ). Đặt dưới /brands vì gateway chỉ proxy các
// prefix /owner/* khai báo tường minh. Thương hiệu phải thuộc đối tác; phạm vi chi nhánh lọc trong controller.
router.get('/brands/:brandId/pt-commission', requirePermission('finance.ptCommission.view'), asyncHandler(financeController.ptCommission));

// Gói nay thuộc cấp thương hiệu (một chủ sở hữu, một brand — xem doc của GymMembershipPlan trong schema): gói do brand
// bán,
// dùng được ở mọi chi nhánh, nên các route này nằm dưới /brands/:id chứ không dưới một gym cụ thể.
// Ghi gói = đặt giá bán của cả chuỗi → chỉ chủ sở hữu. Quản lý vẫn ĐỌC được để tư vấn
// khách. (Bảng quyền gốc ghi "quản lý gói: ✅ theo chi nhánh được gán", nhưng gói đã là
// tài sản cấp thương hiệu — không giới hạn theo chi nhánh được; đã chốt hướng này.)
router.post('/brands/:brandId/plans', requirePartnerOwner, validateBody(planCreateSchema), asyncHandler(planController.create));
router.get('/brands/:brandId/plans', requirePermission('plan.view'), asyncHandler(planController.listOwned));
router.patch('/brands/:brandId/plans/:planId', requirePartnerOwner, validateBody(planUpdateSchema), asyncHandler(planController.update));

// Một route, hai cách nhìn theo vai trò (staff-views.ts): đủ (chủ/quản lý), doanh số không clientId (kế toán).
// Lễ tân KHÔNG có danh sách hội viên (D15b) - chỉ có /front-desk/today bên dưới.
router.get('/gyms/:gymId/memberships', requirePermission(['membership.full', 'membership.sales'], { gymParam: 'gymId' }), asyncHandler(membershipController.listForOwner));
// Item 4 — KPI cho dashboard: đếm check-in theo NGÀY VN + số hội viên đang chạy / sắp hết hạn ngay trong DB (không tải
// danh sách).
// Cổng any-of cùng quyền với hai route láng giềng (checkins, memberships); từng khối trả về chỉ khi vai trò có quyền
// tương ứng (xem controller).
router.get('/gyms/:gymId/stats', requirePermission(['checkin.list', 'membership.full', 'membership.sales'], { gymParam: 'gymId' }), asyncHandler(gymStatsController.get));
// Biểu đồ cho chủ: giờ cao điểm check-in (thứ x giờ, giờ VN), doanh số theo ngày/gói, thu nhập ròng (từ SỔ CÁI
// payment-service), tỷ lệ gia hạn. Cổng any-of; từng phần chỉ trả khi vai trò có quyền tương ứng, ngược lại null (xem
// controller).
router.get('/gyms/:gymId/analytics', requirePermission(['checkin.list', 'membership.full', 'membership.sales', 'finance.wallet.view'], { gymParam: 'gymId' }), asyncHandler(gymAnalyticsController.get));

// Phase 4: gym hiển thị mã QR này ở quầy; hội viên quét để tự check-in.
router.get('/gyms/:gymId/checkin-qr', requirePermission('checkin.qr', { gymParam: 'gymId' }), asyncHandler(checkinController.getGymQr));
router.get('/gyms/:gymId/checkins', requirePermission('checkin.list', { gymParam: 'gymId' }), asyncHandler(checkinController.listForGym));
// Phase 2 / P2.2: lượt vào chi nhánh của PT (tách khỏi lượt của hội viên; không bao giờ lộ khách hàng).
router.get('/gyms/:gymId/pt-checkins', requirePermission('ptCheckin.list', { gymParam: 'gymId' }), asyncHandler(checkinController.listPtForGym));
// D15b - lễ tân: PT đã check-in hôm nay; khách có lịch/check-in hôm nay (chỉ tên hiển thị), chỉ chi nhánh được gán
// (gymParam).
// Lễ tân KHÔNG có đường ghi nào cho PT: lượt PT chỉ do chính PT quét QR (gym_pt_check_ins). Đường GHI duy nhất của lễ
// tân là
// check-in hộ HỘI VIÊN sau khi xác minh danh tính (D15c, bên dưới).
router.get('/gyms/:gymId/pt-checkins/today', requirePermission('ptCheckin.today', { gymParam: 'gymId' }), asyncHandler(checkinController.ptCheckinsToday));
router.get('/gyms/:gymId/front-desk/today', requirePermission('frontDesk.clients', { gymParam: 'gymId' }), asyncHandler(checkinController.frontDeskToday));

// D15c - check-in HỘ hội viên không dùng được QR (quyết định mới của chủ sở hữu, thay D15b #3). Mọi route: phạm vi chi
// nhánh (gymParam) + quyền riêng; danh tính nhân viên lấy từ phiên; phản hồi không cache (có ảnh hồ sơ ký sẵn).
const frontDeskNoStore = noStorePrivate;
router.get('/gyms/:gymId/front-desk/members', frontDeskNoStore, requirePermission('member.search', { gymParam: 'gymId' }), asyncHandler(assistedCheckinController.searchMembers));
router.get('/gyms/:gymId/front-desk/assisted-checkin/config', frontDeskNoStore, requirePermission('checkin.assisted', { gymParam: 'gymId' }), asyncHandler(assistedCheckinController.config));
router.post('/gyms/:gymId/front-desk/assisted-checkin/otp', frontDeskNoStore, requirePermission('checkin.assisted', { gymParam: 'gymId' }), asyncHandler(assistedCheckinController.requestOtp));
router.post('/gyms/:gymId/front-desk/assisted-checkin', frontDeskNoStore, requirePermission('checkin.assisted', { gymParam: 'gymId' }), asyncHandler(assistedCheckinController.checkIn));
router.post('/gyms/:gymId/front-desk/exceptions', frontDeskNoStore, requirePermission('checkin.exception.request', { gymParam: 'gymId' }), asyncHandler(assistedCheckinController.requestException));
router.get('/gyms/:gymId/front-desk/exceptions', frontDeskNoStore, requirePermission(['checkin.exception.request', 'checkin.exception.approve'], { gymParam: 'gymId' }), asyncHandler(assistedCheckinController.listExceptions));
router.post('/gyms/:gymId/front-desk/exceptions/:exceptionId/approve', frontDeskNoStore, requirePermission('checkin.exception.approve', { gymParam: 'gymId' }), asyncHandler(assistedCheckinController.approveException));
router.post('/gyms/:gymId/front-desk/exceptions/:exceptionId/reject', frontDeskNoStore, requirePermission('checkin.exception.approve', { gymParam: 'gymId' }), asyncHandler(assistedCheckinController.rejectException));

// Mời PT về đầu quân cho chi nhánh là việc "người" → chỉ chủ sở hữu, cùng nhóm với đàm
// phán cộng tác PT bên dưới.
router.post('/gyms/:gymId/trainers', requirePartnerOwner, validateBody(affiliationInviteSchema), asyncHandler(affiliationController.invite));

// Phía do chủ gym khởi xướng của đàm phán chia doanh thu (plan §1.2/F3). Router này mount ở /owner, nên đường thật là
// `POST /owner/gyms/:gymId/collaborations` và `PATCH|DELETE /owner/collaborations/:id` — khác với route giống hệt phía
// PT
// `/gyms/:gymId/collaborations` trong pt.routes.ts (mount ở '/').
router.post('/gyms/:gymId/collaborations', requirePartnerOwner, asyncHandler(collaborationController.proposeAsGym));
router.patch('/collaborations/:id', requirePartnerOwner, asyncHandler(collaborationController.respondAsGym));
router.delete('/collaborations/:id', requirePartnerOwner, asyncHandler(collaborationController.terminateAsGym));
// Route bù cho phía chủ gym: phía PT đã có GET (/me/collaborations, pt.routes.ts) nhưng phía owner chưa có route tương
// ứng, dù
// collaborationController.listMine đã rẽ nhánh theo req.user.role và xử lý GYM_OWNER đúng. Thiếu route này chủ gym
// không xem được
// đề xuất cộng tác (đã xác nhận trên bản chạy: CollaborationPanel của GymManagePage.tsx gọi đúng đường này và nhận
// 404).
// Frontend đã chờ GET /owner/collaborations (collaborationService.listForOwner trong api.ts).
router.get('/collaborations', requirePartnerOwner, asyncHandler(collaborationController.listMine));

// Money-flow plan 5.3: cùng kiểu kiểm-quyền-sở-hữu-rồi-proxy như /gyms/:gymId/wallet ở trên. gym-service không có logic
// sổ cái;
// chỉ xác nhận người gọi đúng là chủ gym rồi chuyển tiếp tới endpoint rút tiền nội bộ của payment-service.
router.post('/gyms/:gymId/withdrawals', requirePartnerOwner, asyncHandler(async (req, res) => {
  try {
    const ownerId = principalId(req);
    const gym = await gymService.getOwnedGym(req.params.gymId, ownerId);
    if (gym.dataOrigin === 'SYNTHETIC') {
      res.status(409).json({
        success: false,
        error: { code: 'SYNTHETIC_RECORD_NOT_TRANSACTABLE', message: 'Dữ liệu mẫu (SYNTHETIC) chỉ dùng để hiển thị, không thể rút tiền' },
      });
      return;
    }
    // Phase 5 mục 5.1 — "Yêu cầu rút tiền ❌ đóng băng", điểm quan trọng nhất của tạm khoá:
    // tiền vẫn được ghi nhận vào ví bình thường, chỉ không rút ra được trong lúc điều tra.
    await partnerGuard.assertWithdrawalsAllowed(ownerId);
    // Quyết định của chủ dự án 22/11/2026 (handoff mục 1): nơi nhận tiền LUÔN là tài khoản nhận tiền đã đăng ký của
    // partner, đọc ở đây từ
    // GymPartner.payoutBank*. `payoutInfo` trong body bị bỏ qua (không còn quyết định được tiền đi đâu). Chưa đăng ký
    // tài khoản -> 409.
    const { amount } = req.body ?? {};
    let payout: Awaited<ReturnType<typeof resolveRegisteredPayoutInfo>>;
    try {
      payout = await resolveRegisteredPayoutInfo(gym);
    } catch (pe: any) {
      if (pe instanceof PayoutAccountRequiredError) {
        res.status(409).json({ success: false, error: { code: pe.code, message: pe.message } });
        return;
      }
      throw pe;
    }
    // Người yêu cầu = user đã xác thực (không bao giờ tin trường trong body); payment-service lưu nó trên yêu cầu rút.
    const request = await paymentClient.requestGymWithdrawal(gym.id, amount, { payoutInfo: payout.payoutInfo, requestedByUserId: req.user!.userId }, gym.dataOrigin);
    res.status(201).json({ success: true, data: request });
  } catch (e: any) {
    const status = e.response?.status || e.status || 500;
    const body = e.response?.data ?? { success: false, error: { message: e.message } };
    res.status(status).json(body);
  }
}));

// D15: lịch sử rút tiền — chủ sở hữu và kế toán (chỉ đọc). Kế toán nhận bản che số tài khoản nhận tiền.
router.get('/gyms/:gymId/withdrawals', requirePermission('finance.withdrawals.view', { gymParam: 'gymId' }), asyncHandler(async (req, res) => {
  try {
    const ownerId = principalId(req);
    const gym = await gymService.getOwnedGym(req.params.gymId, ownerId);
    const list = await paymentClient.listGymWithdrawals(gym.id);
    res.json({ success: true, data: Array.isArray(list) ? withdrawalsFor(req.partner!.role, list) : req.partner!.role === 'OWNER' ? list : [] });
  } catch (e: any) {
    const status = e.response?.status || e.status || 500;
    const body = e.response?.data ?? { success: false, error: { message: e.message } };
    res.status(status).json(body);
  }
}));

export default router;
