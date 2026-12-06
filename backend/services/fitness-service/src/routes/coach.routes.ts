import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware";
import { coachController } from "../controllers/coach.controller";

const router = Router();

// Phase 6 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — mount tại
// /coach. Được chặn bằng authMiddleware thường của người dùng cuối (đây là session
// trình duyệt của chính PT, không phải lời gọi service-to-service) — việc phân quyền
// thật ("người gọi có hợp đồng ACTIVE với clientId không") diễn ra bên trong
// coachService ở mỗi request, không phải ở tầng route, vì nó phụ thuộc cặp
// người gọi+clientId chứ không phải một check vai trò tĩnh.
// PT Copilot (Phase 4): adherence toàn roster cho các client ACTIVE của CHÍNH người gọi. Đăng ký trước các route /clients/:clientId/*; path
// cố ý không có :clientId — client nào hiện ra do hợp đồng của PT quyết định, không bao giờ do tham số request.
router.get("/clients/adherence", authMiddleware, coachController.getRosterAdherence as any);
router.get("/clients/:clientId/summary", authMiddleware, coachController.getClientSummary as any);
// PT Copilot (Phase 4, bước 2): audit việc PT duyệt/bỏ qua một đề xuất do AI soạn. Kiểm lại quan hệ PT-client; không ghi dữ liệu client.
router.post("/clients/:clientId/ai-proposals/decision", authMiddleware, coachController.recordAiProposalDecision as any);
// PT Coaching Workspace phase §23 — InBody/tiến độ tải lười, tách khỏi
// summary luôn được tải ở trên (§32: tải các phần chi tiết khi tab được kích hoạt,
// không tải sẵn).
router.get("/clients/:clientId/progress", authMiddleware, coachController.getClientProgress as any);
router.get("/clients/:clientId/workout-schedules", authMiddleware, coachController.getClientWorkoutSchedules as any);
router.post("/clients/:clientId/plans", authMiddleware, coachController.createAndAssignPlan as any);
router.post("/clients/:clientId/plan-draft", authMiddleware, coachController.generatePlanDraft as any);
router.post(
  "/clients/:clientId/cycles/:cycleId/recommendation/approve",
  authMiddleware,
  coachController.approveTrainingRecommendation as any,
);
router.post(
  "/clients/:clientId/cycles/:cycleId/recommendation/reject",
  authMiddleware,
  coachController.rejectTrainingRecommendation as any,
);

// Phase 2 — PT Approve/Modify/Reject đề xuất dinh dưỡng AI của client
// (spec §XXIII).
router.post(
  "/clients/:clientId/cycles/:cycleId/nutrition-recommendation/approve",
  authMiddleware,
  coachController.approveNutritionRecommendation as any,
);
router.post(
  "/clients/:clientId/cycles/:cycleId/nutrition-recommendation/reject",
  authMiddleware,
  coachController.rejectNutritionRecommendation as any,
);
router.post(
  "/clients/:clientId/cycles/:cycleId/nutrition-recommendation/modify",
  authMiddleware,
  coachController.modifyNutritionRecommendation as any,
);
// Tích hợp FitnessRoadmap có PT hỗ trợ (Phase E). PT chỉ được xem roadmap hiện
// tại của client và tạo một bản DRAFT mới cho client xem lại sau — không bao giờ
// activate/advance/rebuild/archive trực tiếp (những việc đó hoàn toàn do client tự
// làm, giống bản nháp do AI sinh).
router.get("/clients/:clientId/roadmap", authMiddleware, coachController.getClientRoadmap as any);
router.post("/clients/:clientId/roadmap/draft", authMiddleware, coachController.createRoadmapDraft as any);

// Mô hình diet break / giai đoạn duy trì — PT chủ động kích hoạt (2026-09-07).
router.post(
  "/clients/:clientId/cycles/:cycleId/nutrition-recommendation/trigger-diet-break",
  authMiddleware,
  coachController.triggerDietBreakRecommendation as any,
);

export default router;
