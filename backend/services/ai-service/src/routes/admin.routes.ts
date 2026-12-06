import { Router } from "express";
import { adminController } from "../controllers/admin.controller";
import { requireAuth } from "../middleware/auth.middleware";
import { requireRole } from "../middleware/requireRole.middleware";

const router = Router();

// Mọi endpoint admin yêu cầu danh tính đã xác minh. API gateway ép role ADMIN trước khi chuyển tiếp;
// requireRole bên dưới là lớp phòng thủ bổ sung, không thay thế: nó vẫn bảo vệ route nếu ai-service bị gọi
// qua đường chuyển tiếp x-user-role mà chưa xác minh (ví dụ tích hợp API Gateway cấu hình sai trên AWS; xem
// audit triển khai AWS, mục 17).
router.use(requireAuth);
router.use(requireRole(["ADMIN"]));

/**
 * GET /admin/ai/overview: thống kê tổng hợp
 */
router.get("/overview", adminController.getOverview);

/**
 * GET /admin/ai/requests: danh sách hội thoại có phân trang
 */
router.get("/requests", adminController.listRequests);

/**
 * GET /admin/ai/requests/:id: chi tiết đầy đủ của một hội thoại
 */
router.get("/requests/:id", adminController.getRequest);

/**
 * GET /admin/ai/queue: hàng đợi plan + số liệu BullMQ trực tiếp
 */
router.get("/queue", adminController.getQueue);

/**
 * GET /admin/ai/errors: plan thất bại + hội thoại có nhiều cảnh báo
 */
router.get("/errors", adminController.getErrors);

router.get("/knowledge", adminController.getKnowledgePipeline);
router.post("/knowledge/jobs/:kind", adminController.enqueueKnowledgePipeline);
router.post(
  "/knowledge/review/:reviewId/approve",
  adminController.approveKnowledgeReviewItem,
);
router.post(
  "/knowledge/review/:reviewId/reject",
  adminController.rejectKnowledgeReviewItem,
);
router.post("/knowledge/schedule", adminController.scheduleKnowledgePipeline);
router.delete("/knowledge/schedule", adminController.clearKnowledgeSchedule);

export default router;
