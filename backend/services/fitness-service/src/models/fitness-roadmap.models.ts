// Schema zod validate request cho FitnessRoadmap / RoadmapPhase và các endpoint wizard (chẩn đoán, dự báo). userId không bao giờ nằm trong body.
import { z } from "zod";

export const RoadmapPhaseTypeSchema = z.enum([
  "FAT_LOSS",
  "DIET_BREAK",
  "MAINTENANCE",
  "LEAN_GAIN",
  "MINI_CUT",
  "RECOMPOSITION",
  "PERFORMANCE",
  "RECOVERY",
]);

export const roadmapPhaseObjectiveSchema = z
  .object({
    maxCycles: z.number().int().min(1).max(52).optional(),
    completed: z.boolean().optional(),
  })
  .strict();

export const roadmapPhaseTransitionRulesSchema = z
  .object({
    completeOnPlannedEndDate: z.boolean().optional(),
    allowDeloadCycle: z.boolean().optional(),
  })
  .strict();

export const createRoadmapPhaseSchema = z.object({
  phaseIndex: z.number().int().min(1),
  name: z.string().min(1).max(200),
  phaseType: RoadmapPhaseTypeSchema,
  plannedStartAt: z.string().datetime().or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
  plannedEndAt: z.string().datetime().or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
  objective: roadmapPhaseObjectiveSchema.optional(),
  constraints: z.record(z.string(), z.unknown()).optional(),
  transitionRules: roadmapPhaseTransitionRulesSchema.optional(),
});

export const createFitnessRoadmapSchema = z.object({
  name: z.string().min(1).max(200),
  goalType: z.string().min(1).max(100),
  plannedStartAt: z.string().datetime().or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
  plannedEndAt: z.string().datetime().or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
  targetMetrics: z.record(z.string(), z.unknown()).optional(),
  configuration: z.record(z.string(), z.unknown()).optional(),
  sourceAssessmentId: z.string().min(1).optional(),
  idempotencyKey: z.string().min(8).max(120).optional(),
  phases: z.array(createRoadmapPhaseSchema).min(1).max(24).optional(),
});

export const activatePhaseSchema = z.object({
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  durationDays: z.number().int().min(1).max(365).optional(),
  name: z.string().min(1).max(200).optional(),
  targetMetrics: z.record(z.string(), z.unknown()).optional(),
  configuration: z.record(z.string(), z.unknown()).optional(),
});

export const addRoadmapPhaseSchema = createRoadmapPhaseSchema;
export const activateRoadmapSchema = activatePhaseSchema;

// Các phase trong đề xuất rebuild giống hệt phase planned thường, trừ việc phaseIndex luôn do
// server gán khi rebuild (tiếp nối từ index lớn nhất hiện có của roadmap), không bao giờ do caller truyền.
export const rebuildPhaseProposalSchema = createRoadmapPhaseSchema.omit({ phaseIndex: true });

export const applyRoadmapRebuildSchema = z.object({
  assessmentId: z.string().min(1),
  phases: z.array(rebuildPhaseProposalSchema).min(1).max(24).optional(),
});

// FitnessRoadmap AI Draft generation (Phase B) — body request cho
// POST /fitness-roadmaps/ai-draft. userId luôn lấy từ req.user!.id,
// không bao giờ từ body này. Xem docs/FITNESS_ROADMAP_AI_DRAFT_DESIGN.md.
export const generateAiRoadmapDraftSchema = z.object({
  goalType: z.string().min(1).max(100),
  timeframeWeeks: z.number().int().min(1).max(104).optional(),
  plannedStartAt: z.string().datetime().or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
  constraints: z.array(z.string().max(200)).max(20).optional(),
  // Đầu ra đã phân tích, đã validate của endpoint POST /ai/agent/goal-image có sẵn
  // (fitness-goal-vision.service.ts) — route này không bao giờ tự gọi vision, chỉ nhận một
  // object thuộc tính mà client đã lấy trước đó. Thuần là tín hiệu nhấn phong cách
  // (hook Phase D), không bao giờ là nguồn sự thật về thành phần cơ thể.
  goalVisualAttributes: z
    .object({
      muscularity: z.enum(["LOW", "MODERATE", "HIGH"]).nullable(),
      relativeLeanness: z.enum(["MODERATE", "LEAN_APPEARANCE", "VERY_LEAN_APPEARANCE"]).nullable(),
      focusMuscles: z.array(z.string()).max(7),
    })
    .strict()
    .optional(),
  // Bổ sung của Gymini Guided Roadmap Creation (design doc §15) — tùy chọn, chi tiết mục
  // tiêu từ wizard mà prompt bản nháp AI có thể dùng để diễn đạt tóm tắt/lý lẽ cụ thể hơn. Không
  // bao giờ bắt buộc, không bao giờ ghi đè logic phase-type dự phòng tất định
  // (mapGoalTypeToFallbackPhaseType vẫn chỉ dựa vào goalType), và không bao giờ là nguồn sự thật
  // thứ hai cho các mục tiêu số thật mà một roadmap được chấp nhận sẽ lưu.
  targetWeightKg: z.number().min(20).max(400).optional(),
  targetBodyFatPercent: z.number().min(3).max(70).optional(),
  trainingDaysPerWeek: z.number().int().min(0).max(7).optional(),
});

// Gymini Guided Roadmap Creation — body POST /fitness-roadmaps/diagnosis.
// Chỉ đọc, không ghi DB, không gọi AI (docs/GYMINI_GUIDED_ROADMAP_CREATION_DESIGN.md
// §15). Mọi field là ghi đè TÙY CHỌN lên giá trị profile/InBody đã lưu ở user-service của
// người gọi — wizard cho người dùng chỉnh một con số trước khi cam kết vào profile, nhưng
// màn chẩn đoán vẫn phải chạy khi không cung cấp gì (rơi hoàn toàn về dữ liệu đã lưu,
// hoặc "Không đủ dữ liệu" tường minh khi cả hai đều không có).
export const fitnessDiagnosisInputSchema = z.object({
  weightKg: z.number().min(20).max(400).optional(),
  heightCm: z.number().min(100).max(250).optional(),
  age: z.number().int().min(13).max(100).optional(),
  gender: z.enum(["MALE", "FEMALE", "OTHER"]).optional(),
  bodyFatPct: z.number().min(3).max(70).optional(),
  // Nguồn gốc của bodyFatPct — thuần thông tin (được trả lại, và dùng để ưu tiên một
  // ghi đè InBody tường minh hơn một ước lượng thủ công/bằng mắt thô khi có cả hai); không
  // bao giờ đổi phép toán.
  bodyFatMethod: z.enum(["manual", "visual_reference", "inbody"]).optional(),
  activityLevel: z
    .enum(["SEDENTARY", "LIGHTLY_ACTIVE", "MODERATELY_ACTIVE", "VERY_ACTIVE", "EXTREMELY_ACTIVE"])
    .optional(),
  trainingDaysPerWeek: z.number().int().min(0).max(7).optional(),
  dailyGoalSteps: z.number().int().min(0).max(50_000).optional(),
  // Trung tính theo mục tiêu cho chính phần phân rã năng lượng (xem
  // computeEnergyBreakdown của fitness-diagnosis.engine.ts, luôn gọi với goal="MAINTENANCE"),
  // nhưng vẫn được chấp nhận ở đây vì văn bản lý lẽ và kiểm tra tính thực tế của mục tiêu CÓ biết mục tiêu.
  goal: z.enum(["WEIGHT_LOSS", "MUSCLE_GAIN", "MAINTENANCE", "ATHLETIC_PERFORMANCE", "RECOMPOSITION"]).optional(),
  targetWeightKg: z.number().min(20).max(400).optional(),
  targetBodyFatPercent: z.number().min(3).max(70).optional(),
  timeframeWeeks: z.number().int().min(1).max(104).optional(),
});

// Gymini Roadmap Projection & Strategy Report Hardening — body POST
// /fitness-roadmaps/projection. Chỉ đọc, không ghi DB, không gọi AI
// (docs/GYMINI_ROADMAP_PROJECTION_HARDENING_DESIGN.md §13). Các field trạng thái hiện
// tại là cùng các ghi đè tùy chọn mà fitnessDiagnosisInputSchema chấp nhận; `phases` là chuỗi
// phase của bản nháp AI (trước khi lưu) hoặc một RoadmapPhase[] đã lưu — .passthrough()
// để cả hai dạng đều validate được mà không bỏ các field mà route này không cần.
export const roadmapPhaseForecastPhaseInputSchema = z
  .object({
    phaseIndex: z.number().int().min(1),
    phaseType: RoadmapPhaseTypeSchema,
    name: z.string().min(1).max(200),
    plannedStartAt: z.string().datetime().or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
    plannedEndAt: z.string().datetime().or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
  })
  .passthrough();

export const roadmapPhaseForecastInputSchema = z.object({
  weightKg: z.number().min(20).max(400).optional(),
  heightCm: z.number().min(100).max(250).optional(),
  age: z.number().int().min(13).max(100).optional(),
  gender: z.enum(["MALE", "FEMALE", "OTHER"]).optional(),
  bodyFatPct: z.number().min(3).max(70).optional(),
  bodyFatMethod: z.enum(["manual", "visual_reference", "inbody"]).optional(),
  activityLevel: z
    .enum(["SEDENTARY", "LIGHTLY_ACTIVE", "MODERATELY_ACTIVE", "VERY_ACTIVE", "EXTREMELY_ACTIVE"])
    .optional(),
  phases: z.array(roadmapPhaseForecastPhaseInputSchema).min(1).max(24),
});

// Chấp nhận một bản nháp AI (hoặc, cùng cấu trúc, một bản nháp do PT sửa sau này) dùng lại
// đúng hình dạng phase của createFitnessRoadmapSchema — bước accept cố ý chỉ là "tạo một
// roadmap", gắn createdByRole=AI ở phía server, không bao giờ do caller truyền.
export const acceptAiRoadmapDraftSchema = createFitnessRoadmapSchema.extend({
  sourceAssessmentId: z.string().min(1).optional(),
});

export type RoadmapPhaseObjective = z.infer<typeof roadmapPhaseObjectiveSchema>;
export type RoadmapPhaseTransitionRules = z.infer<typeof roadmapPhaseTransitionRulesSchema>;
export type CreateFitnessRoadmapInput = z.infer<typeof createFitnessRoadmapSchema>;
export type CreateRoadmapPhaseInput = z.infer<typeof createRoadmapPhaseSchema>;
export type ActivatePhaseInput = z.infer<typeof activatePhaseSchema>;
export type RebuildPhaseProposalInput = z.infer<typeof rebuildPhaseProposalSchema>;
export type ApplyRoadmapRebuildInput = z.infer<typeof applyRoadmapRebuildSchema>;
export type GenerateAiRoadmapDraftInput = z.infer<typeof generateAiRoadmapDraftSchema>;
export type AcceptAiRoadmapDraftInput = z.infer<typeof acceptAiRoadmapDraftSchema>;
export type FitnessDiagnosisInput = z.infer<typeof fitnessDiagnosisInputSchema>;
export type RoadmapPhaseForecastInput = z.infer<typeof roadmapPhaseForecastInputSchema>;
