/**
 * Client gọi /ai/analyze-cycle của ai-service từ fitness-service sau khi một training
 * cycle hoàn thành (và các endpoint AI khác bên dưới). Dùng cùng mẫu x-internal-token + x-user-id
 * mà middleware requireAuth của chính ai-service mong đợi từ gateway.
 */
import axios from "axios";
import { logger } from "@gym-coach/shared";
import { invokeHttpLambda, throwForLambdaHttpError } from "./lambda-http.client";

// Đọc env ở mỗi lần gọi (không chốt lúc import) để process đang chạy luôn theo env
// hiện tại — về hành vi giống hệt production (env không đổi giữa chừng) nhưng cũng cho phép
// các test integration trỏ các lời gọi khác nhau tới các ai-service giả khác nhau trong một
// lần chạy test (xem exercise-progression-ai-explanation.integration.test.ts), điều mà một
// hằng số lúc nạp module không làm được.
function resolveAiServiceUrl(): string {
  return (
    process.env.AI_SERVICE_URL ||
    (process.env.NODE_ENV === "production"
      ? "http://ai-service:3003"
      : "http://localhost:3003")
  );
}

function internalHeaders(userId: string) {
  return {
    "x-internal-token": process.env.INTERNAL_SERVICE_SECRET || "",
    "x-user-id": userId,
  };
}

/**
 * POST sang ai-service. Trên AWS Lambda không có host ai-service: khi AI_LAMBDA_NAME được đặt
 * thì request được gửi bằng invoke Lambda trực tiếp (cùng mẫu với USER_LAMBDA_NAME /
 * AUTH_LAMBDA_NAME trong thư mục này); không thì là một lời gọi HTTP thường tới
 * AI_SERVICE_URL như trước. Giá trị trả về phản chiếu axios (`{ data }`) để caller không đổi.
 */
async function postAi(
  userId: string,
  path: string,
  payload: unknown,
  timeout: number,
): Promise<{ data: any }> {
  const functionName = process.env.AI_LAMBDA_NAME;
  if (functionName) {
    const result = await invokeHttpLambda({
      functionName,
      method: "POST",
      path,
      headers: internalHeaders(userId),
      body: payload,
    });
    throwForLambdaHttpError(result);
    return { data: result.body };
  }
  return axios.post(`${resolveAiServiceUrl()}${path}`, payload, {
    headers: internalHeaders(userId),
    timeout,
  });
}

export interface AnalyzeCycleResult {
  decision: "KEEP" | "ADJUST" | "NEW_PLAN";
  cycleReview: {
    bodyCompositionTrend: string;
    trainingNote: string;
    laggingMuscleGroups: string[];
    confidence: "high" | "low";
  };
  keepDetails: Record<string, unknown> | null;
  adjustDetails: Record<string, unknown> | null;
  newPlanDraft: Record<string, unknown> | null;
  mealPlanDraft: Record<string, unknown> | null;
  aiFallback?: boolean;
}

export async function analyzeCycle(
  userId: string,
  payload: Record<string, unknown>,
): Promise<AnalyzeCycleResult> {
  const res = await postAi(userId, "/ai/analyze-cycle", payload, Number(process.env.CYCLE_ANALYSIS_TIMEOUT_MS ?? 90_000));
  return res.data.data as AnalyzeCycleResult;
}

export async function analyzeCycleSafe(
  userId: string,
  payload: Record<string, unknown>,
): Promise<AnalyzeCycleResult | null> {
  try {
    return await analyzeCycle(userId, payload);
  } catch (error) {
    logger.error(
      { err: (error as Error).message, userId },
      "[training-cycle] analyze-cycle call failed",
    );
    return null;
  }
}

export interface ProposedChange {
  type: "VOLUME" | "LOAD" | "REPS" | "EXERCISE" | "FREQUENCY" | "DELOAD";
  target: string;
  currentValue: string;
  proposedValue: string;
  reason: string;
}

export interface AssessCycleResult {
  decision: "KEEP" | "PROGRESS" | "ADJUST" | "DELOAD" | "REBUILD" | "INSUFFICIENT_DATA";
  headline: string;
  summary: string;
  positiveSignals: string[];
  warningSignals: string[];
  proposedChanges: ProposedChange[];
  missingData: string[];
  safetyNotice: string | null;
  requiresConfirmation: boolean;
  citations: Array<Record<string, unknown>>;
  /** Phase 2 — chỉ có khi request gồm một khối `nutrition`;
     * xem cycle-assessment.schemas.ts của ai-service. */
  nutritionSummary: {
    nutritionDecision: "KEEP_PLAN" | "PROPOSE_ADJUSTMENT" | "REQUEST_MORE_DATA" | "EARLY_REVIEW" | "ESCALATE";
    headline: string;
    explanation: string;
  } | null;
}

/** Gọi POST /ai/assess-cycle mới của ai-service — bổ sung bên cạnh
 * analyzeCycle ở trên, chỉ dùng bởi endpoint /evaluate mới (Adaptive Training Cycle
 * Evaluation), không dùng bởi luồng /complete cũ. AI chỉ GIẢI THÍCH quyết định đã tính
 * tất định (CycleAssessment), không tự quyết định. */
export async function assessCycle(
  userId: string,
  payload: Record<string, unknown>,
): Promise<AssessCycleResult> {
  const res = await postAi(userId, "/ai/assess-cycle", payload, Number(process.env.CYCLE_ANALYSIS_TIMEOUT_MS ?? 90_000));
  return res.data.data as AssessCycleResult;
}

export async function assessCycleSafe(
  userId: string,
  payload: Record<string, unknown>,
): Promise<AssessCycleResult | null> {
  try {
    return await assessCycle(userId, payload);
  } catch (error) {
    logger.error(
      { err: (error as Error).message, userId },
      "[training-cycle] assess-cycle call failed",
    );
    return null;
  }
}

/**
 * openGym FINAL P0 CLOSURE PASS — docs/TRAINING_PROGRESSION_ARCHITECTURE.md
 * §5. Gọi POST /ai/explain-exercise-progression mới của ai-service. Đây là lời gọi làm
 * giàu TÙY CHỌN: quyết định progression tất định và mục tiêu kế tiếp đã được tính xong
 * hoàn toàn (bởi exercise-progression.engine.ts) *trước khi* hàm này được gọi, và hình dạng
 * phản hồi bên dưới không có field quyết định/mục tiêu nào — xem
 * ExplainExerciseProgressionOutputSchema ở ai-service. Chỉ explainExerciseProgressionSafe
 * (bên dưới) được dùng trong code xử lý request; nó không bao giờ throw.
 */
export interface ExplainExerciseProgressionPayload {
  userId: string;
  exerciseName: string;
  loggingMode: "REPS_LOAD" | "BODYWEIGHT_REPS" | "TIME" | "TIME_LOAD" | "DISTANCE_TIME";
  experienceLevel?: "BEGINNER" | "INTERMEDIATE" | "ADVANCED" | "UNKNOWN";
  status:
    | "KEEP"
    | "INCREASE_LOAD"
    | "INCREASE_REPS"
    | "INCREASE_SETS"
    | "DELOAD"
    | "REVIEW"
    | "INSUFFICIENT_DATA";
  currentPerformance: {
    weightKg: number | null;
    reps: number | null;
    durationSeconds: number | null;
    distanceMeters: number | null;
  } | null;
  nextTarget: {
    weightKg: number | null;
    reps: number | null;
    durationSeconds: number | null;
  } | null;
  reasonCodes: string[];
  cycleContext: string;
}

export interface ExplainExerciseProgressionResult {
  explanation: string;
  source: "ai" | "deterministic-fallback";
}

export async function explainExerciseProgression(
  userId: string,
  payload: ExplainExerciseProgressionPayload,
): Promise<ExplainExerciseProgressionResult> {
  const res = await postAi(userId, "/ai/explain-exercise-progression", payload, Number(process.env.EXERCISE_PROGRESSION_EXPLANATION_TIMEOUT_MS ?? 30_000));
  return res.data.data as ExplainExerciseProgressionResult;
}

/**
 * Wrapper fail-soft — trả null với MỌI lỗi (ai-service sập, timeout, lỗi mạng, phản hồi
 * sai dạng). Caller PHẢI coi kết quả null là "không có lời giải thích AI" và rơi về một
 * thông báo cục bộ không AI, không bao giờ là lý do làm lỗi request: bản thân quyết định
 * progression tất định không phụ thuộc lời gọi này thành công.
 */
export async function explainExerciseProgressionSafe(
  userId: string,
  payload: ExplainExerciseProgressionPayload,
): Promise<ExplainExerciseProgressionResult | null> {
  try {
    return await explainExerciseProgression(userId, payload);
  } catch (error) {
    logger.error(
      { err: (error as Error).message, userId, exerciseName: payload.exerciseName },
      "[exercise-progression] explain-exercise-progression call failed",
    );
    return null;
  }
}

export interface AnalyzeFeedbackResult {
  feedbackInterpretation: string;
  sentiment: "positive" | "negative" | "neutral" | "mixed" | "insufficient_feedback";
  complaintValidity: "supported_by_data" | "partially_supported" | "not_supported" | "insufficient_data";
  complaintCategories: string[];
  suggestedImprovementAreas: string[];
  riskFlags: string[];
  recommendedDecisionInfluence: "none" | "minor_adjust" | "adjust" | "deload" | "rebuild_consideration";
  explanationForUser: string;
  explanationForCoach: string;
  citations: Array<Record<string, unknown>>;
  usedFallback: boolean;
}

/** Gọi POST /ai/analyze-feedback của ai-service — Phase 4 của
 * docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md. Chỉ mang tính tư vấn: caller
 * (feedback-analysis.service.ts) lưu nó thành một dòng audit và Phase 5 đưa
 * `recommendedDecisionInfluence` vào Decision Engine như một tín hiệu trong nhiều tín
 * hiệu — bản thân nó không bao giờ quyết định gì. */
export async function analyzeFeedback(
  userId: string,
  payload: Record<string, unknown>,
): Promise<AnalyzeFeedbackResult> {
  const res = await postAi(userId, "/ai/analyze-feedback", payload, Number(process.env.CYCLE_ANALYSIS_TIMEOUT_MS ?? 90_000));
  return res.data.data as AnalyzeFeedbackResult;
}

export async function analyzeFeedbackSafe(
  userId: string,
  payload: Record<string, unknown>,
): Promise<AnalyzeFeedbackResult | null> {
  try {
    return await analyzeFeedback(userId, payload);
  } catch (error) {
    logger.error(
      { err: (error as Error).message, userId },
      "[training-cycle] analyze-feedback call failed",
    );
    return null;
  }
}

export interface GenerateClientPlanDraftResult {
  days: Array<{
    dayNumber: number;
    title: string;
    exercises: Array<{ exerciseId: string; order: number; sets: number; reps: number; note?: string }>;
  }>;
  dataGaps: string[];
  warnings: string[];
  summaryForPt: string;
}

/** Gọi POST /ai/generate-client-plan-draft của ai-service — Phase 7 của
 * docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md. Chỉ là bản nháp: không bao giờ tự gán
 * gì, xem generatePlanDraft của coach.service.ts. */
export async function generateClientPlanDraft(
  ptUserId: string,
  payload: Record<string, unknown>,
): Promise<GenerateClientPlanDraftResult> {
  const res = await postAi(ptUserId, "/ai/generate-client-plan-draft", payload, Number(process.env.CYCLE_ANALYSIS_TIMEOUT_MS ?? 90_000));
  return res.data.data as GenerateClientPlanDraftResult;
}

export async function generateClientPlanDraftSafe(
  ptUserId: string,
  payload: Record<string, unknown>,
): Promise<GenerateClientPlanDraftResult | null> {
  try {
    return await generateClientPlanDraft(ptUserId, payload);
  } catch (error) {
    logger.error(
      { err: (error as Error).message, ptUserId },
      "[coach] generate-client-plan-draft call failed",
    );
    return null;
  }
}

export interface GenerateRoadmapDraftResult {
  summary: string;
  reasoningSummary: string;
  confidence: number;
  phases: Array<{
    phaseType: string;
    name: string;
    plannedDurationWeeks: number;
    objectiveMaxCycles?: number;
    reason: string;
  }>;
  warnings: string[];
  assumptions: string[];
}

/** Gọi POST /ai/generate-roadmap-draft của ai-service — Phase B của công việc
 * roadmap next-phase. Chỉ là bản nháp: fitness-roadmap.service.ts không bao giờ lưu
 * trực tiếp phản hồi này, chỉ đưa lại cho caller để xem xét; xem
 * fitnessRoadmapService.generateAiRoadmapDraft. */
export async function generateRoadmapDraft(
  userId: string,
  payload: Record<string, unknown>,
): Promise<GenerateRoadmapDraftResult> {
  const res = await postAi(userId, "/ai/generate-roadmap-draft", payload, Number(process.env.ROADMAP_DRAFT_TIMEOUT_MS ?? 90_000));
  return res.data.data as GenerateRoadmapDraftResult;
}

export async function generateRoadmapDraftSafe(
  userId: string,
  payload: Record<string, unknown>,
): Promise<GenerateRoadmapDraftResult | null> {
  try {
    return await generateRoadmapDraft(userId, payload);
  } catch (error) {
    logger.error(
      { err: (error as Error).message, userId },
      "[fitness-roadmap] generate-roadmap-draft call failed",
    );
    return null;
  }
}

export interface QueueNutritionPlanResult {
  planId: string;
  jobId: string;
  status: string;
}

/**
 * AI Nutrition Cycle Engine (Gymini) — xếp hàng bộ sinh thực đơn AI sẵn có của ai-service
 * (POST /plans/nutrition/generate, cùng endpoint mà luồng "Generate Plan" thủ công của
 * frontend đã gọi) bằng đúng đường internal-token + x-user-id mà requireAuth đã chấp nhận
 * từ mọi service tin cậy (xem doc của file này). `autoSaveOnComplete: true` báo worker của
 * ai-service (nutrition.processor.ts) đẩy thẳng plan 7 ngày đã xong vào NutritionProgram
 * của fitness-service ngay khi hoàn tất, thay vì chờ người dùng bấm "Save" — xem spec
 * §IV/§XXXIII: người mới không bao giờ được rơi vào một trang Dinh dưỡng trống.
 *
 * Fire-and-forget theo góc nhìn của caller: NutritionGoal tất định (mục tiêu calo/macro)
 * tính bởi nutrition-bootstrap.engine.ts đã tồn tại và dùng được ngay khi lời gọi này được
 * thực hiện — thực đơn là phần thưởng đến muộn hơn một chút, và việc nó lỗi (LLM sập,
 * timeout) không bao giờ được làm lỗi chính onboarding (quy tắc fallback spec §LI).
 */
export async function queueInitialNutritionPlanSafe(
  userId: string,
  payload: Record<string, unknown>,
): Promise<QueueNutritionPlanResult | null> {
  try {
    const res = await postAi(userId, "/plans/nutrition/generate", { ...payload, autoSaveOnComplete: true }, Number(process.env.NUTRITION_BOOTSTRAP_QUEUE_TIMEOUT_MS ?? 15_000));
    const data = res.data?.success ? (res.data.data ?? res.data) : res.data;
    return { planId: data.planId, jobId: data.jobId, status: data.status };
  } catch (error) {
    logger.error(
      { err: (error as Error).message, userId },
      "[nutrition-bootstrap] queue-initial-nutrition-plan call failed",
    );
    return null;
  }
}
