import { Router } from "express";
import { aiQuota } from "../middleware/ai-quota.middleware";
import { planController } from "../controllers/plan.controller";
import { requireAuth } from "../middleware/auth.middleware";
import { requireRole } from "../middleware/requireRole.middleware";
import { expensiveRateLimiter } from "../middleware/ai-rate-limiters";
import { validateBody } from "../middleware/validate.middleware";
import {
  GeneratePlanRequestSchema,
  ExplainPlanRequestSchema,
  AdjustPlanRequestSchema,
  SavePlanToWorkoutLogRequestSchema,
} from "../schemas/plan.schemas";
import {
  GenerateNutritionPlanRequestSchema,
  SaveNutritionPlanToNutritionRequestSchema,
} from "../schemas/nutrition-plan.schemas";

const router = Router();

// Mọi route /plans/* yêu cầu danh tính đã xác minh (requireAuth). Quyền sở hữu từng plan được kiểm trong controller/service theo req.context.userId.
router.use(requireAuth);

/**
 * PUBLIC_AUTHENTICATED_AI. Hai điểm áp giới hạn, dùng chung một ngân sách "ai-expensive" theo người dùng:
 *  - Các route model ĐỒNG BỘ (explain, nutrition/:id/explain) dùng expensiveRateLimiter ngay tại route.
 *  - Các route sinh theo HÀNG ĐỢI (workout/generate, nutrition/generate, adjust, nutrition/:id/adjust) được kiểm bên TRONG lệnh
 *    queue*Generation (services/generation-admission.ts), mà luồng dinh dưỡng trong chat AI cũng gọi: REST và chat dùng chung hạn mức và một request
 *    không bị tính hai lần. Việc kiểm chạy trước khi tạo dòng plan / job nào. Danh tính là req.context.userId; các controller này không bao giờ đọc userId từ body.
 */

/**
 * GET /plans/llm-health: kiểm tra trước, UI gọi trước khi bắt đầu các hành động dùng LLM.
 */
router.get("/llm-health", planController.getLlmHealth);

/**
 * POST /plans/nutrition/:planId/explain: sinh lời giải thích tự nhiên cho một nutrition plan đã COMPLETED.
 */
router.post("/nutrition/:planId/explain", expensiveRateLimiter, aiQuota("heavy"), planController.explainNutritionPlan);

/**
 * POST /plans/nutrition/:planId/adjust: đưa vào hàng đợi một phiên bản đã chỉnh của nutrition plan COMPLETED.
 */
router.post("/nutrition/:planId/adjust", planController.adjustNutritionPlan);

/**
 * DELETE /plans/nutrition/:planId: lưu trữ mềm (soft-archive) một nutrition plan.
 */
router.delete("/nutrition/:planId", planController.archiveNutritionPlan);

/**
 * POST /plans/nutrition/generate: đưa job nền vào hàng đợi để sinh AI Nutrition Plan.
 */
router.post(
  "/nutrition/generate",
  (req, res, next) => {
    const durationWeeks = req.body?.durationWeeks;
    if (durationWeeks !== undefined && Number(durationWeeks) > 1) {
      res.status(400).json({
        success: false,
        error: {
          code: "NUTRITION_PLAN_DURATION_LIMIT",
          message: "Kế hoạch dinh dưỡng AI hiện chỉ hỗ trợ tối đa 1 tuần.",
        },
      });
      return;
    }
    next();
  },
  validateBody(GenerateNutritionPlanRequestSchema),
  planController.generateNutritionPlan,
);

/**
 * GET /plans/nutrition/current: các nutrition plan gần nhất của người dùng đã xác thực.
 */
router.get("/nutrition/current", planController.getCurrentNutritionPlans);

/**
 * POST /plans/workout/generate: đưa việc sinh plan vào hàng đợi bất đồng bộ. Trả 202 kèm planId + jobId; hỏi trạng thái bằng GET /plans/job/:jobId hoặc GET /plans/:planId.
 */
router.post(
  "/workout/generate",
  validateBody(GeneratePlanRequestSchema),
  planController.generatePlan,
);

/**
 * GET /plans/current: tối đa 10 plan COMPLETED gần nhất của người dùng đã xác thực. Đăng ký TRƯỚC /:planId để "current" không bị khớp như một UUID.
 */
router.get("/current", planController.getCurrentPlans);

/**
 * GET /plans/job/:jobId: hỏi trạng thái của job sinh plan bất đồng bộ. Đăng ký TRƯỚC /:planId để tiền tố "job" không bị khớp như một UUID.
 */
router.get("/job/:jobId", planController.getJobStatus);

/**
 * POST /plans/explain: sinh lời giải thích tự nhiên cho một plan COMPLETED. Nhận query ?lang=vi|en (tuỳ chọn).
 */
router.post(
  "/explain",
  expensiveRateLimiter, aiQuota("heavy"),
  validateBody(ExplainPlanRequestSchema),
  planController.explainPlan,
);

/**
 * POST /plans/adjust: đưa vào hàng đợi một phiên bản mới đã chỉnh của plan COMPLETED hiện có.
 */
router.post(
  "/adjust",
  validateBody(AdjustPlanRequestSchema),
  planController.adjustPlan,
);

/**
 * POST /plans/:planId/revert: hoàn tác một lần chỉnh: khôi phục plan mà plan (đã chỉnh) này đã thay thế.
 */
router.post("/:planId/revert", planController.revertPlanAdjustment);

/**
 * GET /plans/pt/pending-review: PT lấy các plan đang chờ mình review (chỉ role PT, requireRole). PHẢI đứng trước /:planId để "pt" không bị khớp như một planId.
 */
router.get(
  "/pt/pending-review",
  requireRole(["PT"]),
  planController.getPTPendingReviews,
);

/**
 * POST /plans/:planId/pt-review: PT gửi quyết định duyệt/từ chối một plan (chỉ role PT, requireRole).
 */
router.post(
  "/:planId/pt-review",
  requireRole(["PT"]),
  planController.submitPTReview,
);

/**
 * DELETE /plans/:planId: lưu trữ mềm một plan, không xoá lịch sử tập.
 */
router.delete("/:planId", planController.archivePlan);

/**
 * POST /plans/:planId/save-to-workout-log: lưu một plan AI đã COMPLETED vào lịch tập của người dùng.
 */
router.post(
  "/:planId/save-to-workout-log",
  validateBody(SavePlanToWorkoutLogRequestSchema),
  planController.savePlanToWorkoutLog,
);

/**
 * POST /plans/:planId/save-to-nutrition: lưu một plan AI đã COMPLETED vào lịch dinh dưỡng của người dùng.
 */
router.post(
  "/:planId/save-to-nutrition",
  validateBody(SaveNutritionPlanToNutritionRequestSchema),
  planController.saveNutritionPlan,
);

router.post(
  "/nutrition/:planId/save-to-nutrition",
  validateBody(SaveNutritionPlanToNutritionRequestSchema),
  planController.saveNutritionPlan,
);

/**
 * GET /plans/:planId: lấy một plan theo ID (mọi trạng thái).
 */
router.get("/:planId", planController.getPlanById);

export default router;
