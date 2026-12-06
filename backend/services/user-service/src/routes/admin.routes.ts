import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware";
import { roleMiddleware } from "../middleware/role.middleware";
import { bookingController } from "../controllers/booking.controller";
import { ptRestrictionController } from "../controllers/pt-restriction.controller";
import { adminReconciliationController } from "../controllers/admin-reconciliation.controller";
import adminPtListingRoutes from "./admin-pt-listing.routes";
import disputeCaseAdminRoutes from "./dispute-case-admin.routes";
import { disputeCaseController } from "../controllers/dispute-case.controller";
import lateOpenReconciliationRoutes from "./late-open-reconciliation.routes";
import d65bResolutionRoutes from "./d65b-resolution.routes";
import disputeCaseReplacementRoutes from "./dispute-case-replacement.routes";
import disputeCaseAppealObligationRoutes from "./dispute-case-appeal-obligation.routes";

const router = Router();

// Mọi route ở đây chỉ dành cho admin. Gateway cũng chặn /admin/* theo vai trò; đây là lớp kiểm ở phía service để quy tắc vẫn đúng
// kể cả khi request đi thẳng vào service.
router.use(authMiddleware, roleMiddleware(["ADMIN"]));

// ── Buổi tập bị tranh chấp ──────────────────────────────────────────
router.get("/sessions/disputed", bookingController.listDisputed as any);
// Báo cáo đối soát tiền, chỉ đọc: các dòng tất toán cần người xử lý, việc kết thúc chưa xác nhận, tranh chấp theo độ tuổi SLA.
router.get("/sessions/reconciliation", roleMiddleware(["ADMIN"]), adminReconciliationController.get as any);
// Admin đọc một buổi tập (GET /sessions/:id dành cho hai bên của buổi).
router.get("/sessions/:id", disputeCaseController.adminSession as any);
router.post("/sessions/:id/resolve", bookingController.resolveDispute as any);

// ── Dispute Case: hồ sơ điều tra một buổi tập bị tranh chấp. Chỉ ghi nhận và quyết định, không thực thi (xem dispute-case.service.ts). ──
// Thay thế một quyết định đã duyệt nhưng chưa có hiệu lực (khai báo TRƯỚC router dispute-cases, có cờ riêng).
router.use("/dispute-cases/:caseId/replacements", disputeCaseReplacementRoutes);
// Nghĩa vụ chính thức sau khi thắng kháng cáo (tạo / thử lại, đồng bộ). Khai báo trước router dispute-cases; nằm sau cờ của quy trình V2.1.
router.use("/dispute-cases/:caseId/appeal-consequences", disputeCaseAppealObligationRoutes);
router.use("/dispute-cases", disputeCaseAdminRoutes);

// ── Đối soát buổi mở muộn (cổng an toàn cuối): lối thoát bốn mắt cho một bước D77-OPEN của buổi THƯỜNG (không có Case, không rà soát chính sách). Không bao giờ đụng tới các bảng dispute-case. ──
router.use("/late-open-reconciliations", lateOpenReconciliationRoutes);

// ── D65-B: admin xử lý bốn mắt số tiền đang GIỮ của một buổi NO_SHOW (chưa hoàn tiền, hợp đồng đã kết thúc). Chỉ NOT_DELIVERED, và chỉ trả về cho client. ──
router.use("/unconfirmed-session-resolutions", d65bResolutionRoutes);

// ── Tạm đình chỉ PT (hợp đồng KHÔNG bị đụng tới; xem pt-restriction.service.ts) ──────────
// Đường dẫn cố định /pts/suspended được khai báo trước các đường có tham số, dù đường có tham số không có cái nào chỉ một đoạn sau /pts/
// nên không che nó. Admin thực hiện là req.user.id.
router.get("/pts/suspended", ptRestrictionController.listSuspended as any);
router.post("/pts/:ptUserId/suspend", ptRestrictionController.suspend as any);
router.post("/pts/:ptUserId/lift-suspension", ptRestrictionController.lift as any);
router.post("/pts/:ptUserId/restrictions/justify", ptRestrictionController.justify as any);
router.get("/pts/:ptUserId/restrictions", ptRestrictionController.history as any);
// Phạm vi CONTRACT: hạn chế / gỡ hạn chế MỘT hợp đồng của PT, và đổi phạm vi của một hạn chế (nâng / thu hẹp).
router.post("/pts/:ptUserId/contracts/:contractId/restrict", ptRestrictionController.restrictContract as any);
router.post("/pts/:ptUserId/contracts/:contractId/lift-restriction", ptRestrictionController.liftContract as any);
router.post("/pts/:ptUserId/restrictions/change-scope", ptRestrictionController.changeScope as any);

// ── Quản lý listing: hàng đợi duyệt, quyết định, sửa trực tiếp và gỡ ảnh của PT ──────────────────
// (phía gym tự mount /listings/gyms trong gym-service).
router.use("/listings/pts", adminPtListingRoutes);

export default router;
