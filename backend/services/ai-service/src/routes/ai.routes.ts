import { Router } from "express";
import { aiQuota } from "../middleware/ai-quota.middleware";
import { aiController } from "../controllers/ai.controller";
import { cycleAnalysisController } from "../controllers/cycle-analysis.controller";
import { cycleAssessmentController } from "../controllers/cycle-assessment.controller";
import { feedbackAnalysisController } from "../controllers/feedback-analysis.controller";
import { clientPlanDraftController } from "../controllers/client-plan-draft.controller";
import { roadmapDraftController } from "../controllers/roadmap-draft.controller";
import { exerciseProgressionExplanationController } from "../controllers/exercise-progression-explanation.controller";
import { dayMacroEstimateController } from "../controllers/day-macro-estimate.controller";
import { inbodyExplanationController } from "../controllers/inbody-explanation.controller";
import { goalAdviceController } from "../controllers/goal-advice.controller";
import { requireAuth } from "../middleware/auth.middleware";
import { askRateLimiter, expensiveRateLimiter, internalAiRateLimiter } from "../middleware/ai-rate-limiters";
import { bindRequestIdentity } from "../services/request-identity";
import { requireTrustedService } from "../middleware/require-trusted-service.middleware";
import { validateBody, validateQuery } from "../middleware/validate.middleware";
import {
  AskRequestSchema,
  FeedbackRequestSchema,
  GenerateWorkoutRequestSchema,
  GetConversationsQuerySchema,
} from "../schemas/ai.schemas";
import sessionRoutes from "./session.routes";
import memoryRoutes from "./memory.routes";
import fitnessAgentRoutes from "./fitness-agent.routes";
import aiSubscriptionRoutes from "./ai-subscription.routes";

const router = Router();

// Mọi route /ai/* đều yêu cầu danh tính đã xác minh (requireAuth). Router con (/agent, /sessions, /memories) thừa hưởng middleware này.
router.use(requireAuth);
router.use("/agent", fitnessAgentRoutes);

router.use("/sessions", sessionRoutes);
router.use("/memories", memoryRoutes);
router.use("/subscription", aiSubscriptionRoutes);

// Các bucket theo người dùng (ask 20/60s, expensive 10/60s, do service gọi 30/60s) nằm trong
// middleware/ai-rate-limiters.ts để một bucket dùng chung giữa nhiều file route không bị lệch.
// Mount sau requireAuth: chỉ từ đây req.context.userId mới đáng tin.

router.post(
  "/ask",
  askRateLimiter,
  aiQuota("chat"),
  validateBody(AskRequestSchema),
  bindRequestIdentity,
  aiController.ask,
);

router.post(
  "/ask/stream",
  askRateLimiter,
  aiQuota("chat"),
  validateBody(AskRequestSchema),
  bindRequestIdentity,
  aiController.askStream,
);

// "Tính macro cả ngày" từ mô tả tự do (day-macro-estimate.ts): chỉ đọc, mỗi request một lần gọi LLM để trích xuất.
router.post("/nutrition/day-estimate", expensiveRateLimiter, aiQuota("heavy"), dayMacroEstimateController.estimate);

// "Giải thích thể trạng" cho một bản ghi InBody (docs/ai-product/inbody-interpretation-design.md): chỉ đọc, mỗi request một lần gọi LLM.
router.post("/inbody/interpret", expensiveRateLimiter, aiQuota("heavy"), inbodyExplanationController.interpret);

// "AI đề xuất mục tiêu": model chỉ chọn trong các mục tiêu mà rào an toàn tất định cho phép; chỉ đọc, mỗi request một lần gọi LLM.
router.post("/goal-advice", expensiveRateLimiter, goalAdviceController.advise);

router.get(
  "/conversations",
  validateQuery(GetConversationsQuerySchema),
  aiController.getConversations,
);

router.post(
  "/feedback",
  validateBody(FeedbackRequestSchema),
  aiController.submitFeedback,
);

router.get("/feedback/stats", aiController.getFeedbackStats);

// Bucket "ai-expensive" dùng chung với các route vision (fitness-agent.routes.ts), các route
// /plans/* generate/adjust/explain và gợi ý cải thiện của marketplace.
router.post(
  "/generate-workout",
  expensiveRateLimiter, aiQuota("heavy"),
  validateBody(GenerateWorkoutRequestSchema),
  aiController.generateWorkout,
);

// Lưu ý: POST /ai/generate-plan đã bị gỡ. Dùng POST /plans/workout/generate (endpoint chuẩn duy nhất).

// fitness-service gọi (service-to-service; requireAuth nhận cặp x-internal-token + x-user-id) sau khi
// một training cycle hoàn tất.
//
// Sáu route bên dưới (analyze-cycle ... explain-exercise-progression) chỉ dành cho service tin cậy:
// chúng nhận `userId` trong body và payload đã tính sẵn từ fitness-service, nơi chịu trách nhiệm phân quyền
// user/PT cho dữ liệu nó gửi. Không dành cho người dùng cuối, nên requireTrustedService từ chối mọi caller
// không phải lời gọi service trơn (JWT người dùng, hoặc gateway chuyển tiếp JWT; gateway proxy toàn bộ /ai/*).
// internalAiRateLimiter giới hạn theo người dùng gốc (req.context.userId từ x-user-id), không bao giờ theo
// `userId` trong body.
router.post("/analyze-cycle", requireTrustedService, internalAiRateLimiter, cycleAnalysisController.analyzeCycle);

// Đánh giá Training Cycle thích ứng: fitness-service gọi từ POST /training-cycles/:id/evaluate kèm kết quả
// Decision Engine đã tính sẵn; endpoint này chỉ giải thích, không quyết định. Bổ sung thêm, không thay
// /analyze-cycle (luồng /complete cũ vẫn gọi nguyên trạng).
router.post("/assess-cycle", requireTrustedService, internalAiRateLimiter, cycleAssessmentController.assessCycle);

// Phase 4 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md: fitness-service gọi kèm CycleFeedbackSummary đã
// tính sẵn theo luật (không dùng AI); endpoint này chỉ diễn giải. Chỉ là tín hiệu tham khảo, Decision
// Engine (Phase 5) dùng như một đầu vào trong nhiều đầu vào, không phải quyết định cuối.
router.post("/analyze-feedback", requireTrustedService, internalAiRateLimiter, feedbackAnalysisController.analyzeFeedback);

// Phase 7 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md: coach.service.ts của fitness-service gọi khi PT bấm
// "Gợi ý bằng AI" lúc soạn plan cho client. Chỉ trả BẢN NHÁP, không lưu thành plan thật ở đây; PT phải
// xem/sửa và tự gửi qua POST /coach/clients/:clientId/plans có sẵn.
router.post("/generate-client-plan-draft", requireTrustedService, internalAiRateLimiter, clientPlanDraftController.generateDraft);

// Sinh bản nháp FitnessRoadmap (Phase B của roadmap next-phase): fitness-service gọi từ
// POST /fitness-roadmaps/ai-draft. Chỉ trả đề xuất chuỗi phase dạng NHÁP, không lưu ở đây; user/PT phải
// chấp nhận qua POST /fitness-roadmaps/ai-draft/accept của fitness-service thì mới tạo FitnessRoadmap thật.
// Xem docs/FITNESS_ROADMAP_AI_DRAFT_DESIGN.md.
router.post("/generate-roadmap-draft", requireTrustedService, internalAiRateLimiter, roadmapDraftController.generateDraft);

// openGym FINAL P0 CLOSURE PASS, docs/TRAINING_PROGRESSION_ARCHITECTURE.md §5. fitness-service gọi từ
// GET /workouts/exercises/:id/progression/explanation, endpoint TÙY CHỌN, tách riêng và chậm hơn, frontend
// gọi khi cần; không phải phụ thuộc của endpoint /workouts/exercises/:id/progression nhanh và luôn có.
// Chỉ giải thích quyết định progression đã tính; schema response không có trường quyết định/mục tiêu,
// nên không có đường nào để phần này ghi đè kết quả của engine xác định.
router.post("/explain-exercise-progression", requireTrustedService, internalAiRateLimiter, exerciseProgressionExplanationController.explain);

export default router;
