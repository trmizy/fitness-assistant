import { Router, type Request, type Response } from 'express';
import { evidenceUploadController } from '../controllers/evidence-upload.controller';
import { extractUser, requireAuth, requireRoles } from '../middleware/auth.middleware';
import { gymController } from '../controllers/gym.controller';
import { gymAdminLifecycleController } from '../controllers/gym-admin-lifecycle.controller';
import { brandController } from '../controllers/brand.controller';
import { membershipController } from '../controllers/membership.controller';
import { asyncHandler } from '../middleware/asyncHandler';
import { validateBody } from '../middleware/validate.middleware';
import { gymAdminUpdateSchema } from '../schemas/gym.schemas';
import { partnerController } from '../controllers/partner.controller';
import { partnerDiligenceController } from '../controllers/partner-diligence.controller';
import { commissionRateController } from '../controllers/commission-rate.controller';
import { complaintCaseController } from '../controllers/complaint-case.controller';
import { complaintController } from '../controllers/complaint.controller';
import { complaintPhotoController } from '../controllers/complaint-photo.controller';
import { branchDocumentPhotoController } from '../controllers/branch-document-photo.controller';
import { gymBranchReviewController } from '../controllers/gym-branch-review.controller';
import { gymHoursController } from '../controllers/gym-hours.controller';
import { gymPhotoController } from '../controllers/gym-photo.controller';
import { gymBranchDocumentController } from '../controllers/gym-branch-document.controller';

import { applicationReviewController, blockSelfServicePartner } from '../controllers/application-review.controller';
import { rejectApplicationSchema, reopenIssueSchema, requestChangesSchema } from '../schemas/application.schemas';
import { adminAmenityRouter, adminGymListingRouter } from './admin-listing.routes';

const router = Router();
// Toàn bộ router /admin: phải đăng nhập và có vai trò ADMIN.
router.use(extractUser, requireAuth, requireRoles('ADMIN'));

// Listing Management B2: kiểm duyệt tin đăng (bản sửa, sửa trực tiếp, ảnh) và danh mục tiện ích + đề xuất tiện ích.
router.use('/listings/gyms', adminGymListingRouter);
router.use('/amenities', adminAmenityRouter);

// Vòng 4 / Phase C: danh sách kiểm duyệt gym/brand cho admin. Không có ?status= (hoặc giá trị không hợp lệ,
// bị bỏ qua) thì lấy tất cả; giao diện tự mặc định PENDING_REVIEW.
router.get('/gyms', asyncHandler(gymController.listAllForAdmin));
router.patch('/gyms/:id/status', asyncHandler(gymController.setStatus));
// FIX2-ADMIN Q5: tạm khoá / bỏ tạm khoá / đóng tạm thời / mở lại MỘT chi nhánh, mỗi lần đều có lý do + dòng audit.
router.patch('/gyms/:id/lifecycle', asyncHandler(gymAdminLifecycleController.apply));
// "Quản lý gym & owner": admin sửa trực tiếp thông tin chi nhánh (tên/địa chỉ có hiệu lực ngay,
// không cần chủ gym duyệt lại — xem gymService.updateGymAsAdmin).
router.patch('/gyms/:id', validateBody(gymAdminUpdateSchema), asyncHandler(gymController.updateAsAdmin));
// C2: hành động riêng để duyệt đổi tên/địa chỉ của gym ĐÃ được duyệt (lần duyệt ĐẦU TIÊN của gym
// đi chung vào route /status ở trên — xem doc của gymService.setStatus).
router.patch('/gyms/:id/approve-rename', asyncHandler(gymController.approveRename));
// GYM_MANAGEMENT master spec §60/§62 — "Yêu cầu chỉnh sửa" theo từng trường, thay vì chỉ có
// duyệt/từ chối. Không đổi `status` — xem doc comment ở gymService.requestChanges.
router.post('/gyms/:id/request-changes', asyncHandler(gymController.requestChanges));
// C3: việc cần xử lý khi chủ gym đóng vĩnh viễn chi nhánh: các membership còn ACTIVE ở đó cần admin
// chạy refundByAdmin(reason: 'GYM_CLOSED') có sẵn.
router.get('/gyms/permanently-closed', asyncHandler(gymController.listPermanentlyClosed));
// GYM_BRANCH_FORM_SPEC.md, Phase 6 — workspace duyệt của admin: wizard thu giờ mở cửa/tiện nghi/ảnh/giấy tờ xác minh
// mà một dòng `GET /admin/gyms` không mang theo (giờ/ảnh/giấy tờ nằm ở bảng riêng) — 3 route này để màn chi tiết
// chờ duyệt hiển thị được chúng.
router.get('/gyms/:id/hours', asyncHandler(gymHoursController.getForAdmin));
router.get('/gyms/:id/photos', asyncHandler(gymPhotoController.listForAdmin));
router.get('/gyms/:id/branch-documents', asyncHandler(gymBranchDocumentController.listForAdmin));
// GYM_BRANCH_FORM_SPEC.md, Phase 4 — hành động "Yêu cầu chỉnh sửa" RIÊNG cho lần nộp wizard đầu tiên (PENDING_REVIEW)
// của chi nhánh
// (7 nhóm, trả chi nhánh về DRAFT để chủ gym sửa trong wizard) — khác /gyms/:id/request-changes ở trên (chỉ tên/địa
// chỉ,
// không đụng status). Lý do tách thành hai cơ chế: xem doc của GymBranchReviewIssue trong schema.
router.post('/gyms/:id/branch-review-issues', asyncHandler(gymBranchReviewController.requestChanges));
router.get('/gyms/:id/branch-review-issues', asyncHandler(gymBranchReviewController.listAllForAdmin));

// C1: giống các route gym ở trên: danh sách kiểm duyệt, cùng hành động riêng "Duyệt đổi tên thương hiệu"
// cho brand đã có tên được duyệt.
router.get('/brands', asyncHandler(brandController.listAllForAdmin));
router.patch('/brands/:id/approve-rename', asyncHandler(brandController.approveRename));

// Hoàn tiền membership NGOẠI LỆ, chỉ admin (money-flow plan §2.4): chỉ cho vi phạm của gym / đóng cửa / lỗi giao dịch,
// `reason` bắt buộc và được kiểm theo danh sách cố định. Thay cho route cũ POST /me/gym-memberships/:id/refund (cho
// client tự hủy
// và nhận hoàn theo tỷ lệ); nay client chỉ còn POST /me/gym-memberships/:id/cancel-membership và mất phần chưa dùng.
router.post('/gym-memberships/:id/refund', asyncHandler(membershipController.refundByAdmin));

// P0 cluster E2: membership mà việc tự hoàn tiền cứ thất bại quá số lần retry kích hoạt của payment-service;
// người xử lý từ đây.
router.get('/gym-memberships/pending-issues', asyncHandler(membershipController.listPendingIssues));
router.post('/gym-memberships/:id/resolve-pending-issue', asyncHandler(membershipController.resolvePendingIssue));

// ── Quản lý đối tác phòng tập (Phase 2) ──────────────────────────────────────
router.get('/partners/queue', asyncHandler(partnerDiligenceController.queue));
// GYM_MANAGEMENT master spec §61: dòng KPI tổng quan của trang quản lý gym cho admin.
router.get('/partners/overview-stats', asyncHandler(partnerDiligenceController.overviewStats));
// Hồ sơ đối tác TỰ ĐĂNG KÝ — hàng đợi duyệt. Phải đứng trước /partners/:id.
router.get('/partners/applications', applicationReviewController.list);
router.get('/partners', asyncHandler(partnerController.list));
// Đã ngừng: chủ phòng gym tự đăng ký (/auth/partner-applications) rồi admin duyệt hồ sơ.
// Không còn đường admin tạo/cấp tài khoản chủ gym — xem GYM_PARTNER_SELF_ONBOARDING_SPEC.md.
const retiredOwnerProvisioning = (_req: Request, res: Response) =>
  res.status(410).json({
    success: false,
    error: {
      code: 'ENDPOINT_RETIRED',
      message: 'Admin không còn tạo hồ sơ hay cấp tài khoản chủ phòng gym. Chủ gym tự đăng ký, admin duyệt tại "Hồ sơ đăng ký".',
    },
  });
router.post('/partners', retiredOwnerProvisioning);
router.get('/partners/:id', asyncHandler(partnerController.detail));
router.patch('/partners/:id', blockSelfServicePartner, asyncHandler(partnerController.update));
router.get('/partners/:id/audit-log', asyncHandler(partnerController.auditLog));

// ── Duyệt hồ sơ đối tác tự đăng ký — MỘT vòng đời, mọi bước có dấu vết PartnerAuditLog ──────────────
router.get('/partners/:id/application', applicationReviewController.get);
router.get('/partners/:id/application/documents/:docType/file', applicationReviewController.documentFile);
router.post('/partners/:id/application/documents/:docType/accept', applicationReviewController.acceptDocument);
router.post('/partners/:id/application/request-changes', validateBody(requestChangesSchema), applicationReviewController.requestChanges);
router.post('/partners/:id/application/issues/:issueId/resolve', applicationReviewController.resolveIssue);
router.post('/partners/:id/application/issues/:issueId/reopen', validateBody(reopenIssueSchema), applicationReviewController.reopenIssue);
router.post('/partners/:id/application/approve', applicationReviewController.approve);
router.post('/partners/:id/application/reject', validateBody(rejectApplicationSchema), applicationReviewController.reject);
router.post('/partners/:id/application/reopen', applicationReviewController.reopen);

// 2.1/2.3 — cấp tài khoản: đã ngừng (trả 410); chỉ còn gửi lại / thu hồi thư mời OWNER sẵn có.
router.post('/partners/:id/provision', retiredOwnerProvisioning);
router.post('/partners/:id/invitations/:invitationId/resend', asyncHandler(partnerController.resendInvitation));
router.post('/partners/:id/invitations/:invitationId/revoke', asyncHandler(partnerController.revokeInvitation));

// 2.3 — hành động lên từng tài khoản.
// B41: vai trò partner theo user id, cho danh sách user của admin (khai báo TRƯỚC các route /:accountId).
router.get('/partner-accounts/roles', asyncHandler(partnerController.rolesByUserIds));
// Mọi vai trò nhân viên partner (không phải OWNER) trong một lần gọi — bộ lọc partnerRole của danh sách user admin.
router.get('/partner-accounts/role-index', asyncHandler(partnerController.roleIndex));
router.post('/partner-accounts/:accountId/reset-password', asyncHandler(partnerController.resetPassword));
router.post('/partner-accounts/:accountId/force-logout', asyncHandler(partnerController.forceLogout));
router.delete('/partner-accounts/:accountId', asyncHandler(partnerController.revokeAccount));
router.post('/partners/:id/transfer-ownership', asyncHandler(partnerController.transferOwnership));

// 2.3 — "Xem dưới góc nhìn đối tác": chỉ đọc, bắt buộc ghi nhật ký (partnerController tự làm).
router.get('/partners/:id/view-as', asyncHandler(partnerController.viewAsPartner));

// Phase 4 — thẩm định: giấy tờ, nhật ký trao đổi, điều khoản đã chốt, từ chối/mở lại.
router.get('/partners/:id/documents', asyncHandler(partnerDiligenceController.listDocuments));
router.put('/partners/:id/documents/:docType', blockSelfServicePartner, asyncHandler(partnerDiligenceController.upsertDocument));
router.post('/partners/:id/documents/:docType/verify', blockSelfServicePartner, asyncHandler(partnerDiligenceController.verifyDocument));
router.get('/partners/:id/contact-log', asyncHandler(partnerDiligenceController.listContactLog));
router.post('/partners/:id/contact-log', asyncHandler(partnerDiligenceController.addContactLog));
router.post('/partners/:id/reject', blockSelfServicePartner, asyncHandler(partnerDiligenceController.reject));
router.post('/partners/:id/reopen', blockSelfServicePartner, asyncHandler(partnerDiligenceController.reopen));
// GYM_MANAGEMENT master spec §60 — trục thẩm định riêng (không dùng cho REJECTED, dùng
// /reject ở trên để rejectedAt/rejectionReason và verificationStatus không lệch nhau).
router.patch('/partners/:id/verification-status', blockSelfServicePartner, asyncHandler(partnerDiligenceController.setVerificationStatus));
router.patch('/partners/:id/assigned-admin', asyncHandler(partnerDiligenceController.assignAdmin));
// §65 — "INTERNAL NOTES (Owner-invisible)". Cố ý CHỈ mount ở đây, không bao giờ ở
// owner.routes.ts — đó chính là điều làm nó "owner-invisible".
router.get('/partners/:id/internal-notes', asyncHandler(partnerDiligenceController.listInternalNotes));
router.post('/partners/:id/internal-notes', asyncHandler(partnerDiligenceController.addInternalNote));

// Phase 5 — tạm khoá / bỏ tạm khoá / chấm dứt.
router.post('/partners/:id/suspend', asyncHandler(partnerController.suspend));
router.post('/partners/:id/unsuspend', asyncHandler(partnerController.unsuspend));
router.get('/partners/:id/termination-impact', asyncHandler(partnerController.terminationImpact));
router.post('/partners/:id/terminate', asyncHandler(partnerController.terminate));

// Phase 5 — chiết khấu nền tảng: mức chung có ngày hiệu lực.
router.get('/commission-rate', asyncHandler(commissionRateController.current));
router.get('/commission-rate/history', asyncHandler(commissionRateController.history));
router.post('/commission-rate', asyncHandler(commissionRateController.setRate));

// GYM_MANAGEMENT master spec, Phase 5 — Khiếu nại/Vi phạm. Một hàng đợi chung
// (?status=OPEN|IN_PROGRESS|RESOLVED) bất kể nguồn; tab "Khiếu nại" trên hồ sơ đối tác dùng
// route riêng theo partnerId ngay dưới đây.
router.get('/complaints', asyncHandler(complaintController.queue));
router.post('/complaints', asyncHandler(complaintController.createByAdmin));
router.get('/complaints/:id', asyncHandler(complaintController.detail));
router.patch('/complaints/:id/status', asyncHandler(complaintController.updateStatus));
router.patch('/complaints/:id/assigned-admin', asyncHandler(complaintController.assignAdmin));
router.get('/complaint-photos/:token', asyncHandler(complaintPhotoController.serve));
router.get('/complaint-photos/:token/url', asyncHandler(evidenceUploadController.complaintPhotoUrl));
router.get('/partners/:id/complaints', asyncHandler(complaintController.listForPartner));

// Dispute V2.1 Slice 3: lớp hồ sơ (Case) trên khiếu nại gym. Mọi thao tác GHI bị từ chối (409 GYM_CASE_DISABLED) khi cờ
// GYM_COMPLAINT_CASE_ENABLED không bật; đọc thì luôn dùng được. Danh tính chỉ lấy từ token; body .strict();
// Idempotency-Key tùy chọn.
router.post('/complaints/:id/case', asyncHandler(complaintCaseController.open));
// INT-15: dữ liệu chỉ-đọc cho ô chọn khi mở case (operationId gymComplaint.membershipOptions).
router.get('/complaints/:id/membership-options', asyncHandler(complaintCaseController.membershipOptions));
// INT-09: khai báo TRƯỚC /:id để 'capabilities' không bị hiểu thành id của case.
router.get('/complaint-cases/capabilities', asyncHandler(complaintCaseController.capabilities));
router.get('/complaint-cases', asyncHandler(complaintCaseController.list));
router.get('/complaint-cases/:id', asyncHandler(complaintCaseController.detail));
router.get('/complaint-cases/:id/history', asyncHandler(complaintCaseController.history));
router.post('/complaint-cases/:id/assign', asyncHandler(complaintCaseController.assign));
router.post('/complaint-cases/:id/transition', asyncHandler(complaintCaseController.transition));
router.post('/complaint-cases/:id/request-more', asyncHandler(complaintCaseController.requestMore));
router.post('/complaint-cases/:id/recollect', asyncHandler(complaintCaseController.recollect));
router.post('/complaint-cases/:id/claims', asyncHandler(complaintCaseController.claim));
router.post('/complaint-cases/:id/assessments', asyncHandler(complaintCaseController.assessment));
router.post('/complaint-cases/:id/finding', asyncHandler(complaintCaseController.finding));
router.post('/complaint-cases/:id/proposal', asyncHandler(complaintCaseController.propose));
router.post('/complaint-cases/:id/decision', asyncHandler(complaintCaseController.decision));
router.post('/complaint-cases/:id/ack-evidence-change', asyncHandler(complaintCaseController.ack));
router.post('/complaint-cases/:id/shares', asyncHandler(complaintCaseController.share));
router.post('/complaint-cases/:id/statements', asyncHandler(complaintCaseController.statementOnBehalf));
router.post('/complaint-cases/:id/evidence', asyncHandler(complaintCaseController.evidenceOnBehalf));
router.post('/complaint-cases/:id/execute', asyncHandler(complaintCaseController.execute));
router.post('/complaint-cases/:id/reconcile-execution', asyncHandler(complaintCaseController.reconcile));
// A1: hội viên có đúng một lần kháng nghị để mở lại case đã kết luận; người xét độc lập được admin chỉ định ở đây
// (không tự động).
router.post('/complaint-cases/:id/appeal/reviewer', asyncHandler(complaintCaseController.assignAppealReviewer));
// E3: thay quyết định đã duyệt nhưng CHƯA phát sinh tiền / tác động nghiệp vụ (đề xuất -> một admin KHÁC duyệt hoặc từ
// chối).
router.post('/complaint-cases/:id/decision-replacement', asyncHandler(complaintCaseController.replacementPropose));
router.post('/complaint-cases/:id/decision-replacement/approve', asyncHandler(complaintCaseController.replacementApprove));
router.post('/complaint-cases/:id/decision-replacement/reject', asyncHandler(complaintCaseController.replacementReject));

// GYM_BRANCH_FORM_SPEC.md, Phase 3 — bước 6 "Xác minh". Bản phản chiếu phía admin của route phục vụ ảnh bên owner
// (xem doc của branch-document-photo.controller.ts); màn duyệt đầy đủ giấy tờ này thuộc Phase 6.
router.get('/branch-documents/:token', asyncHandler(branchDocumentPhotoController.serve));
router.get('/branch-documents/:token/url', asyncHandler(evidenceUploadController.branchDocumentUrl));

export default router;
