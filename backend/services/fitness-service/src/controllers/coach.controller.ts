// Controller của PT/coach: validate request, lấy ptUserId từ token đã xác thực (không bao giờ từ body/param), gọi coachService
// — nơi kiểm lại quan hệ PT-client ACTIVE ở từng request.
import { Response } from "express";
import { z } from "zod";
import type { AuthRequest } from "../middleware/auth.middleware";
import { coachService } from "../services/coach.service";
import { createManualProgramSchema } from "../models/fitness.models";
import { createFitnessRoadmapSchema } from "../models/fitness-roadmap.models";
import { cycleThresholds } from "../config/cycle-thresholds.config";

const generatePlanDraftSchema = z.object({
  ptNotes: z.string().max(1000).optional(),
  daysPerWeek: z.number().int().min(1).max(7),
  durationWeeks: z.number().int().min(1).max(52),
});

const reviewNutritionRecommendationSchema = z.object({
  assessmentId: z.string().min(1).optional(),
  note: z.string().max(1000).optional(),
});

const reviewTrainingRecommendationSchema = z.object({
  assessmentId: z.string().min(1).optional(),
});

const triggerDietBreakSchema = z.object({
  note: z.string().max(1000).optional(),
});

// Safety-floor audit (2026-09-07): trước đây đây là một `.min(800)` trần trụi,
// không giải thích — một con số khác, không có lý do, so với rào chắn an toàn 1200 của
// các engine tất định (cycleThresholds.nutritionAdaptive.minPrescriptionCalories). Dùng lại
// đúng hằng số đó ở đây (đây vẫn chỉ là kiểm tra hình dạng request; coachService.
// modifyNutritionRecommendation -> applyNutritionReviewDecision mới là check có thẩm quyền, với
// thông báo lỗi tiếng Việt hành động được — xem doc của assertCalorieFloor).
const modifyNutritionRecommendationSchema = z.object({
  assessmentId: z.string().min(1).optional(),
  note: z.string().max(1000).optional(),
  calories: z
    .number()
    .int()
    .min(
      cycleThresholds.nutritionAdaptive.minPrescriptionCalories,
      `Calo phải từ ${cycleThresholds.nutritionAdaptive.minPrescriptionCalories} kcal trở lên`,
    )
    .max(10000, "Calo không được vượt quá 10000 kcal"),
  protein: z.number().min(0).max(1000),
  carbs: z.number().min(0).max(2000),
  fat: z.number().min(0).max(1000),
});

function handleServiceError(res: Response, error: any, fallbackMessage: string): void {
  if (error?.status) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  res.status(500).json({ error: fallbackMessage });
}

const aiProposalDecisionSchema = z.object({
  decision: z.enum(["APPROVED", "DISMISSED"]),
  proposalId: z.string().min(1).max(64),
  proposalTypes: z.array(z.enum(["MESSAGE_DRAFT", "PLAN_REVIEW_SUGGESTION", "CHECKIN_QUESTION", "ASSIGN_PLAN_SUGGESTION"])).min(1).max(6),
  basedOnCount: z.number().int().min(0).max(50),
});

const rosterAdherenceQuerySchema = z.object({ windowDays: z.coerce.number().int().refine((n) => [7, 14, 28].includes(n), "windowDays must be 7, 14 or 28").optional() });

export const coachController = {
  /** POST /coach/clients/:clientId/ai-proposals/decision — audit việc PT duyệt/bỏ qua một đề xuất do AI soạn (không ghi dữ liệu client). */
  async recordAiProposalDecision(req: AuthRequest, res: Response): Promise<void> {
    try {
      const parsed = aiProposalDecisionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.errors[0]?.message ?? "Invalid body" });
        return;
      }
      res.json({ success: true, data: await coachService.recordAiProposalDecision(req.user!.id, req.params.clientId, parsed.data) });
    } catch (error: any) {
      handleServiceError(res, error, "Failed to record the proposal decision");
    }
  },

  /** GET /coach/clients/adherence — adherence toàn roster cho các client ACTIVE của PT đã xác thực (id PT lấy từ token, không bao giờ là tham số). */
  async getRosterAdherence(req: AuthRequest, res: Response): Promise<void> {
    try {
      const parsed = rosterAdherenceQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.errors[0]?.message ?? "Invalid query" });
        return;
      }
      res.json({ success: true, data: await coachService.getRosterAdherence(req.user!.id, parsed.data.windowDays ?? 14) });
    } catch (error: any) {
      handleServiceError(res, error, "Failed to load roster adherence");
    }
  },

  // Phase 6 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md
  async getClientSummary(req: AuthRequest, res: Response): Promise<void> {
    try {
      const result = await coachService.getClientSummary(req.user!.id, req.params.clientId);
      res.json(result);
    } catch (error: any) {
      handleServiceError(res, error, "Failed to fetch client summary");
    }
  },

  async getClientProgress(req: AuthRequest, res: Response): Promise<void> {
    try {
      const result = await coachService.getClientProgress(req.user!.id, req.params.clientId);
      res.json(result);
    } catch (error: any) {
      handleServiceError(res, error, "Failed to fetch client progress");
    }
  },

  async getClientWorkoutSchedules(req: AuthRequest, res: Response): Promise<void> {
    try {
      const limit = req.query.limit ? Number(req.query.limit) : undefined;
      const { startDate, endDate } = req.query as Record<string, string | undefined>;
      const result = await coachService.getClientWorkoutSchedules(req.user!.id, req.params.clientId, {
        limit,
        startDate,
        endDate,
      });
      res.json(result);
    } catch (error: any) {
      handleServiceError(res, error, "Failed to fetch client workout schedules");
    }
  },

  async createAndAssignPlan(req: AuthRequest, res: Response): Promise<void> {
    try {
      const input = createManualProgramSchema.parse(req.body);
      const result = await coachService.createAndAssignPlan(req.user!.id, req.params.clientId, input);
      res.status(201).json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ error: error.errors[0]?.message ?? "Invalid input" });
        return;
      }
      handleServiceError(res, error, "Failed to create and assign plan");
    }
  },

  async approveTrainingRecommendation(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { assessmentId } = reviewTrainingRecommendationSchema.parse(req.body ?? {});
      const result = await coachService.approveTrainingRecommendation(
        req.user!.id,
        req.params.clientId,
        req.params.cycleId,
        assessmentId,
      );
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ error: error.errors[0]?.message ?? "Invalid input" });
        return;
      }
      handleServiceError(res, error, "Failed to approve training recommendation");
    }
  },

  async rejectTrainingRecommendation(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { assessmentId } = reviewTrainingRecommendationSchema.parse(req.body ?? {});
      const result = await coachService.rejectTrainingRecommendation(
        req.user!.id,
        req.params.clientId,
        req.params.cycleId,
        assessmentId,
      );
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ error: error.errors[0]?.message ?? "Invalid input" });
        return;
      }
      handleServiceError(res, error, "Failed to reject training recommendation");
    }
  },

  // Phase 2 — PT Approve/Modify/Reject đề xuất dinh dưỡng AI của client
  // (spec §XXIII). `cycleId` nêu assessment của cycle NÀO (một client có thể có lịch sử
  // cycle); `assessmentId` tùy chọn ghim một assessment cụ thể, mặc định là assessment
  // COMPLETED mới nhất.
  async approveNutritionRecommendation(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { assessmentId } = reviewNutritionRecommendationSchema.parse(req.body ?? {});
      const result = await coachService.approveNutritionRecommendation(
        req.user!.id,
        req.params.clientId,
        req.params.cycleId,
        assessmentId,
      );
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ error: error.errors[0]?.message ?? "Invalid input" });
        return;
      }
      handleServiceError(res, error, "Failed to approve nutrition recommendation");
    }
  },

  async rejectNutritionRecommendation(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { assessmentId, note } = reviewNutritionRecommendationSchema.parse(req.body ?? {});
      const result = await coachService.rejectNutritionRecommendation(
        req.user!.id,
        req.params.clientId,
        req.params.cycleId,
        assessmentId,
        note,
      );
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ error: error.errors[0]?.message ?? "Invalid input" });
        return;
      }
      handleServiceError(res, error, "Failed to reject nutrition recommendation");
    }
  },

  async modifyNutritionRecommendation(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { assessmentId, note, calories, protein, carbs, fat } =
        modifyNutritionRecommendationSchema.parse(req.body ?? {});
      const result = await coachService.modifyNutritionRecommendation(
        req.user!.id,
        req.params.clientId,
        req.params.cycleId,
        { calories, protein, carbs, fat },
        assessmentId,
        note,
      );
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ error: error.errors[0]?.message ?? "Invalid input" });
        return;
      }
      handleServiceError(res, error, "Failed to modify nutrition recommendation");
    }
  },

  // Mô hình diet break / giai đoạn duy trì — PT chủ động kích hoạt (2026-09-07).
  async triggerDietBreakRecommendation(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { note } = triggerDietBreakSchema.parse(req.body ?? {});
      const result = await coachService.triggerDietBreakRecommendation(
        req.user!.id,
        req.params.clientId,
        req.params.cycleId,
        note,
      );
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ error: error.errors[0]?.message ?? "Invalid input" });
        return;
      }
      handleServiceError(res, error, "Failed to trigger diet break recommendation");
    }
  },

  // Phase 7 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md
  async generatePlanDraft(req: AuthRequest, res: Response): Promise<void> {
    try {
      const input = generatePlanDraftSchema.parse(req.body);
      const result = await coachService.generatePlanDraft(req.user!.id, req.params.clientId, input);
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ error: error.errors[0]?.message ?? "Invalid input" });
        return;
      }
      handleServiceError(res, error, "Failed to generate plan draft");
    }
  },

  async getClientRoadmap(req: AuthRequest, res: Response): Promise<void> {
    try {
      const roadmap = await coachService.getClientRoadmap(req.user!.id, req.params.clientId);
      res.json(roadmap);
    } catch (error: any) {
      handleServiceError(res, error, "Failed to fetch client's fitness roadmap");
    }
  },

  async createRoadmapDraft(req: AuthRequest, res: Response): Promise<void> {
    try {
      const input = createFitnessRoadmapSchema.parse(req.body ?? {});
      const roadmap = await coachService.createRoadmapDraftForClient(req.user!.id, req.params.clientId, input);
      res.status(201).json(roadmap);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ error: error.errors[0]?.message ?? "Invalid input" });
        return;
      }
      handleServiceError(res, error, "Failed to create roadmap draft for client");
    }
  },
};
