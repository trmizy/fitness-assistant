import { withReason } from "./generation-fail-reason";
import { randomUUID } from "node:crypto";
import { isPtRosterAdherenceQuestion, parseRosterWindow, formatRosterOverview } from "./pt-copilot-roster";
import { isPtProposalRequest, pickProposalClient, buildClientProposals, proposalLines } from "./pt-copilot-proposals";
import { isBeginnerStartQuestion, buildBeginnerStartAnswer } from "./beginner-start";
import { friendlyStepDetail } from "./friendly-step-detail";
import { tryFirstSessionGuidance, tryExerciseHowTo, tryHomeNoEquipmentAnswer, tryDishAdditionAnalysis } from "./guidance-turns";
import { detectDirectionGoal, buildDirectionAnswer, parseDirectionChoice, questionForDirectionChoice } from "./training-direction";
import {
  parseRoadmapTimeframe, resolveRoadmapTimeframe, timeframeForGenerator, draftTotalWeeks, timeframeMet, describeTimeframe,
  DEFAULT_ROADMAP_TIMEFRAME_WEEKS, type RoadmapTimeframe,
} from "./revision/roadmap-timeframe";
import {
  parseWorkoutSessionRequest, detectBodyPartConstraint, detectBodyPartClear, parseBodyPartDecisionAnswer, planBodyPartRemoval,
  type BodyPartKey, type MuscleProfile,
} from "./revision/workout-draft-intents";

/** Loại trừ một bộ phận cơ thể theo phạm vi bản nháp (xem tryReviseWorkoutPlanDraft). */
type BodyPartExclusion = { key: BodyPartKey; part: string; reason: "PAIN" | "PREFERENCE"; since: string };
/** Câu hỏi có/không đang mở của chính agent về việc bỏ một bộ phận cơ thể, gắn với bản nháp mà nó được hỏi. */
type PendingBodyPartDecision = { key: BodyPartKey; part: string; reason: "PAIN" | "PREFERENCE"; emptiedDays: string[]; askedAt: string };
import { ApiError, RateLimitedError, RateLimitUnavailableError } from "../errors/api-error";
import { fingerprintOf } from "./generation-operations";
import { currentClientRequestId } from "./request-identity";
import { comparePtRank } from "./pt-ranking";
import { AgentPreferencesSchema, FITNESS_SCORING, PROGRAM_SCORING_V2, scorePT, scoreTrainingProgramV2, agentActionRisk, logger, type AgentPreferences, type AgentActionKind } from "@gym-coach/shared";
import { prisma, conversationRepository, PlanStatus } from "../repositories/conversation.repository";
import { conversationService } from "./conversation.service";
import { llmService } from "./llm.service";
import { GenerateNutritionPlanRequestSchema } from "../schemas/nutrition-plan.schemas";
import { createHash } from "node:crypto";
import {
  extractNutritionConstraints, mergeNutritionConstraints, constraintSetIsEmpty, constraintPromptLines,
  unsupportedRestrictionMessage, findExclusionViolations, EMPTY_CONSTRAINTS, type NutritionConstraintSet,
} from "./nutrition-food-constraints";
import { fitnessAgentTools, type AgentIdentity } from "./fitness-agent-tools";
import { parseFitnessAgentIntent, parseConstraintPhrase, normalizeAgentText } from "./fitness-agent-intent";
import { classifyAgentTurnAct, mayStartMutation } from "./agent-turn-act";
import { parseMinutes, parseSessionsPerWeek, parseTrainingDays } from "../agent-workflow/slot-values";
import { isLikelyFoodSubstitutionMessage, extractFoodSubstitutionIntent } from "./food-substitution-extractor";
import { isLikelyMealLogMessage, extractMealLogIntent } from "./meal-log-extractor";
import { profileExtractor } from "../llm/profile_extractor";
import { intentRouter } from "../llm/intent_router";
import { inputParser } from "../llm/input_parser";
import { recommendationEngine } from "../llm/recommendation_engine";
import { narrateRecommendations, extractGoalIntentGrounding } from "../llm/recommendation_narrator";
import { narrateProgramRecommendations } from "../llm/program_recommendation_narrator";
import { dedupeCertificates, localizeHistoryNote, partialDaysAnswerNote, partialDaysLabel, uniqueStrings } from "../llm/recommendation_card_text";
import { runWorkflowTurn, registerWorkflow, RESUME_SENTINEL } from "../agent-workflow/orchestrator";
import { workflowStateRepository } from "../agent-workflow/workflow-state.repository";
import { createRoadmapWorkflow } from "../agent-workflow/workflows/roadmap.workflow";
import { findPtWorkflow, findTrainingProgramWorkflow, resolveBudgetPreference } from "../agent-workflow/workflows/find-pt-program.workflow";
import { explainEmptyPtSearch, profileValuesNote, type PtSearchOrigins, type PtSearchReference } from "./pt-search-explain";
import { extractPtSearchSlots, resolveBudgetUnit, stripDirectiveSegment, type PtBudgetUnit } from "./pt-search-extract";
import { createWorkoutPlanWorkflow } from "../agent-workflow/workflows/create-workout-plan.workflow";
import { createNutritionPlanWorkflow } from "../agent-workflow/workflows/create-nutrition-plan.workflow";
import { updateGoalWorkflow, UPDATE_GOAL_INTENT_KIND } from "../agent-workflow/workflows/update-goal.workflow";
import { ciMode, unifiedCoachMode } from "../conversational-intelligence";
import { runGlobalTurn } from "../conversational-intelligence/global/global-turn";
import { profileFailureAnswer } from "../conversational-intelligence/global/profile-errors";
import { classifyConfirmationUtterance, confirmationBoundaryAnswer, deriveConfirmationState, mergeConfirmationState } from "./confirmation-boundary";
import { GOAL_LABEL } from "../conversational-intelligence/responses";
import type { Goal } from "../conversational-intelligence";
import { fromConfirmationBoundary, fromGlobalRouteResult, fromLegacyIntentKind } from "./turn-understanding/adapters";
import type { UnifiedTurnUnderstanding } from "./turn-understanding/types";
import { planBoundedTurn } from "./bounded-turn/planner";
import { executeBoundedTurn } from "./bounded-turn/executor";
import type { BoundedTurnPlan } from "./bounded-turn/types";
import { tryReviseRecommendation, tryRevisePtBudgetFollowUp } from "./revision/pt-program-revision";
import { tryReviseNutritionTarget } from "./revision/nutrition-revision";
import { tryExplainUnsupportedPermanentAdd, tryExplainUnsupportedPermanentSwap } from "./revision/workout-guards";
import { parseSubstituteSavedExerciseRequest, parseDayFilter, findOccurrencesByName } from "./revision/substitute-saved-exercise";
import { exercisesPerDayFor, convertAiPlanToDraft } from "./ai-workout-draft";

registerWorkflow(createRoadmapWorkflow);
registerWorkflow(findPtWorkflow);
registerWorkflow(findTrainingProgramWorkflow);
registerWorkflow(createWorkoutPlanWorkflow);
registerWorkflow(createNutritionPlanWorkflow);
registerWorkflow(updateGoalWorkflow);

const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });

/**
 * Câu hiển thị cho người dùng khi ngân sách sinh nội dung tính phí dùng chung từ chối (hoặc không đánh giá được) một lần sinh dinh dưỡng khởi tạo từ chat; trả null với mọi lỗi khác để nơi gọi ném lại.
 * Trung thực: chưa có gì được đưa vào hàng đợi.
 */
/** Id lượt hội thoại đã lưu mới nhất trong session ("none" nếu chưa có): thứ tự lượt phía server dùng để phân biệt thử lại với yêu cầu mới. */
async function previousTurnId(userId: string, sessionId: string): Promise<string> {
  const last = await prisma.conversation.findFirst({ where: { userId, sessionId }, orderBy: { createdAt: "desc" }, select: { id: true } });
  return last?.id ?? "none";
}

/**
 * Khoá operation cho một lần sinh dinh dưỡng khởi tạo từ chat.
 *  - Có request id của client (web client hiện tại): `chat:req:<id>`. Một hành động của người dùng đặt tên đúng một lần sinh; id được cố định trước khi gửi request và tồn tại qua việc lưu response, mất response,
 *    server khởi động lại và mọi lượt sau. Dùng lại id với tham số khác bị từ chối bởi fingerprint của operation.
 *  - Không có (client cũ): suy ra yếu hơn từ lượt ĐÃ LƯU mới nhất + đúng tham số. Nó chống trùng một lần thử lại xảy ra TRƯỚC khi lượt được lưu, nhưng thử lại SAU khi lưu thì không phân biệt được với yêu cầu
 *    mới và bắt đầu một operation tính phí mới. Không tuyên bố là idempotent đầy đủ.
 */
async function nutritionGenerationKey(kind: "propose" | "revise", userId: string, sessionId: string, params: unknown, actionId?: string): Promise<string> {
  const clientRequestId = currentClientRequestId();
  if (clientRequestId) return `chat:req:${clientRequestId}`;
  const turn = await previousTurnId(userId, sessionId);
  return kind === "propose"
    ? `chat:nutrition:${sessionId}:${turn}:${fingerprintOf(params)}`
    : `chat:nutrition-rev:${actionId}:${turn}:${fingerprintOf(params)}`;
}

function generationAdmissionRefusal(err: unknown): string | null {
  if (err instanceof RateLimitedError) {
    return `Bạn đã dùng hết lượt tạo/tính lại kế hoạch bằng AI trong lúc này nên mình chưa tạo thực đơn mới — bạn thử lại sau khoảng ${err.retryAfterSeconds} giây nhé.`;
  }
  if (err instanceof RateLimitUnavailableError) {
    return "Hệ thống giới hạn lượt dùng AI đang tạm thời không khả dụng nên mình chưa tạo thực đơn mới — bạn thử lại sau ít phút nhé.";
  }
  if (err instanceof ApiError && err.code === "IDEMPOTENCY_KEY_CONFLICT") {
    return "Mã yêu cầu này đã được dùng cho một nội dung khác nên mình không tạo thực đơn mới — bạn gửi lại yêu cầu như một tin nhắn mới nhé.";
  }
  if (err instanceof ApiError && err.code === "OPERATION_IN_PROGRESS") {
    return "Yêu cầu tạo thực đơn giống hệt đang được xử lý — bạn đợi giây lát rồi nhắn lại nhé (mình sẽ không tạo trùng).";
  }
  return null;
}
/** Khoá operation cho một lần sinh workout AI khởi tạo từ chat (cùng hợp đồng với nutritionGenerationKey). */
async function workoutGenerationKey(kind: "propose" | "revise", userId: string, sessionId: string, params: unknown, actionId?: string): Promise<string> {
  const clientRequestId = currentClientRequestId();
  if (clientRequestId) return `chat:req:${clientRequestId}`;
  const turn = await previousTurnId(userId, sessionId);
  return kind === "propose"
    ? `chat:workout:${sessionId}:${turn}:${fingerprintOf(params)}`
    : `chat:workout-rev:${actionId}:${turn}:${fingerprintOf(params)}`;
}

function workoutAdmissionRefusal(err: unknown): string | null {
  if (err instanceof RateLimitedError) {
    return `Bạn đã dùng hết lượt tạo/tính lại kế hoạch bằng AI trong lúc này nên mình chưa tạo lịch tập mới — bạn thử lại sau khoảng ${err.retryAfterSeconds} giây nhé.`;
  }
  if (err instanceof RateLimitUnavailableError) {
    return "Hệ thống giới hạn lượt dùng AI đang tạm thời không khả dụng nên mình chưa tạo lịch tập mới — bạn thử lại sau ít phút nhé.";
  }
  if (err instanceof ApiError && err.code === "IDEMPOTENCY_KEY_CONFLICT") {
    return "Mã yêu cầu này đã được dùng cho một nội dung khác nên mình không tạo lịch tập mới — bạn gửi lại yêu cầu như một tin nhắn mới nhé.";
  }
  if (err instanceof ApiError && err.code === "OPERATION_IN_PROGRESS") {
    return "Yêu cầu tạo lịch tập giống hệt đang được xử lý — bạn đợi giây lát rồi nhắn lại nhé (mình sẽ không tạo trùng).";
  }
  return null;
}

/** Đưa vào hàng đợi việc sinh workout AI THẬT (cùng worker mà POST /plans/workout/generate dùng). Trả id Plan/job. */
async function queueAiWorkoutPlan(
  identity: AgentIdentity, sessionId: string,
  params: { goal: string; daysPerWeek: number; exercisesPerDay: number },
  kind: "propose" | "revise", actionId?: string,
): Promise<{ planId: string; jobId: string }> {
  const idempotencyKey = await workoutGenerationKey(kind, identity.userId, sessionId, params, actionId);
  const queued = await conversationService.queuePlanGeneration({
    userId: identity.userId, goal: params.goal, durationWeeks: 8, daysPerWeek: params.daysPerWeek,
    exercisesPerDay: params.exercisesPerDay, idempotencyKey,
  });
  return { planId: queued.planId, jobId: String(queued.jobId) };
}

export type AgentBlock = { type: "PT_RECOMMENDATIONS" | "PROGRAM_RECOMMENDATIONS" | "ACTION_CONFIRMATION" | "GOAL_ANALYSIS" | "ACTION_RESULT" | "SUBSTITUTE_RESULT" | "CYCLE_EVALUATION_RESULT" | "IMAGE_CHAT" | "WORKFLOW_MISSING_DATA" | "PROFILE_UPDATE_CONFIRMATION" | "WORKOUT_PLAN_PREVIEW" | "NUTRITION_PLAN_PREVIEW" | "SUBSTITUTE_SAVED_EXERCISE_PREVIEW" | "NUTRITION_DAY_ESTIMATE" /* day-macro-estimate.ts (chat "tính macro cả ngày") */; [key: string]: unknown };
const TRAINING_DECISION_LABEL_VI: Record<string, string> = {
  KEEP: "Giữ nguyên", PROGRESS: "Tăng tải", ADJUST: "Điều chỉnh nhỏ", DELOAD: "Giảm tải (deload)",
  REBUILD: "Xây lại chương trình", INSUFFICIENT_DATA: "Chưa đủ dữ liệu",
};
const NUTRITION_DECISION_LABEL_VI: Record<string, string> = {
  KEEP_PLAN: "Giữ nguyên dinh dưỡng", PROPOSE_ADJUSTMENT: "Đề xuất điều chỉnh", PROPOSE_DIET_BREAK: "Đề xuất nghỉ diet break",
  REQUEST_MORE_DATA: "Cần thêm dữ liệu", EARLY_REVIEW: "Cần xem xét sớm", ESCALATE: "Cần chuyên gia xem xét",
};
// Object phụ thuộc có thể ghi: import có tên của ESM không gán lại được, nên test stub trực tiếp fitnessAgentDeps.tools.* / .extractFoodSubstitutionIntent thay vì mock cả module.
export const fitnessAgentDeps = { tools: fitnessAgentTools, extractFoodSubstitutionIntent, extractMealLogIntent, profileExtractor, narrateRecommendations, narrateProgramRecommendations };

/**
 * Sinh bản nháp roadmap theo HỢP ĐỒNG THỜI GIAN của chat (roadmap-timeframe.ts; audit BDG-18: trước đây cứng 16 tuần). Bộ sinh chỉ nhận độ dài như gợi ý trong prompt, nên TỔNG THẬT của bản nháp được đo lại sau đó:
 * khi người dùng yêu cầu độ dài cụ thể mà bản nháp lệch, MỘT lần thử lại sửa lỗi nêu rõ yêu cầu; bản nháp gần hơn được giữ và nơi gọi nói rõ phần lệch còn lại (câu trả lời không bao giờ khẳng định độ dài mà bản nháp không có).
 */
async function generateRoadmapDraftForTimeframe(identity: AgentIdentity, goalType: string, tf: RoadmapTimeframe, constraints?: string[]): Promise<{ draft: any; actualWeeks: number }> {
  const base: Record<string, unknown> = { goalType, ...(constraints?.length ? { constraints } : {}) };
  const weeks = timeframeForGenerator(tf);
  let draft: any = await fitnessAgentDeps.tools.generateRoadmapDraft(identity, { ...base, ...(weeks !== undefined ? { timeframeWeeks: weeks } : {}) });
  let actual = draftTotalWeeks(draft);
  if (tf.source === "USER" && actual > 0 && !timeframeMet(tf.weeks, actual)) {
    const corrective = [...(constraints ?? []), `Tổng thời lượng tất cả các giai đoạn PHẢI đúng ${tf.weeks} tuần.`].slice(-20);
    try {
      const retry: any = await fitnessAgentDeps.tools.generateRoadmapDraft(identity, { ...base, constraints: corrective, timeframeWeeks: tf.weeks });
      const retryWeeks = draftTotalWeeks(retry);
      if (retryWeeks > 0 && Math.abs(retryWeeks - tf.weeks) < Math.abs(actual - tf.weeks)) { draft = retry; actual = retryWeeks; }
    } catch (err) {
      logger.warn({ err: (err as Error)?.message }, "[roadmap] corrective retry for the requested timeframe failed; keeping the first draft");
    }
  }
  return { draft, actualWeeks: actual };
}

// Dùng chung cho proposePlanBundle (bản nháp đầu) và tryReviseRoadmapDraft (bản nháp đã sửa) để thẻ xác nhận được dựng giống hệt nhau: bản sửa không bao giờ là bản xem trước thứ hai có hình dạng khác.
/**
 * A statement (no "?") that revises a pending roadmap draft. By design any constraint revises the bundle — including diet and
 * intensity ("ăn chay giúp tôi", "Tập nhẹ nhàng hơn giúp tôi"), which the roadmap generator takes as constraints — EXCEPT a
 * message about the menu / a dish / a meal (the meal-plan feature owns those: "thực đơn tôi muốn có cá hồi" used to regenerate
 * the roadmap) and a bare acknowledgement ("cảm ơn", "ok").
 */
export function isRoadmapRevisionStatement(text: string): boolean {
  const s = normalizeAgentText(text);
  const roadmapWord = /\b(lo trinh|giai doan|ke hoach dai han|trong \d+ (tuan|thang)|\d+ (tuan|thang)|khong gioi han thoi gian)\b/.test(s);
  if (/\b(thuc don|mon an|mon|bua (sang|trua|toi|phu|an))\b/.test(s) && !roadmapWord) return false;
  if (/^(cam on|thanks?|thank you|ok|oke|okay|duoc|vang|da|u|uh|tot|hay qua)\b[\s!.]*(ban|nhe|nha|nhieu)?[\s!.]*$/.test(s)) return false;
  return true;
}

const ROADMAP_PHASE_LABEL_VI: Record<string, string> = {
  FAT_LOSS: "Giảm mỡ", DIET_BREAK: "Nghỉ giữa kỳ", MAINTENANCE: "Duy trì", LEAN_GAIN: "Tăng cơ nạc", MINI_CUT: "Cắt ngắn",
  RECOMPOSITION: "Tái cấu trúc cơ thể", PERFORMANCE: "Hiệu suất", RECOVERY: "Hồi phục",
};

/** Tên trường profile/onboarding theo cách người dùng gọi (missingFields của bootstrap fitness-service). */
const PROFILE_FIELD_LABEL_VI: Record<string, string> = {
  activityLevel: "mức độ vận động", age: "tuổi", gender: "giới tính", heightCm: "chiều cao", weightKg: "cân nặng",
  currentWeight: "cân nặng", goal: "mục tiêu", experienceLevel: "trình độ tập", dateOfBirth: "ngày sinh",
};

type NutritionPreview = { status: "ACTIVE_GOAL" | "COMPUTED"; calories: number; protein: number; carbs: number; fat: number } | null;
/**
 * Một training cycle ACTIVE không thuộc roadmap nào ("legacy"): fitness-service từ chối kích hoạt phase roadmap khi còn một cycle như vậy. Thẻ nêu tên nó và việc xác nhận sẽ đóng nó (completeCycle: giữ lịch sử + assessment) trước khi roadmap bắt đầu.
 */
type LegacyCycle = { id: string; name: string | null; startDate: string | null } | null;

function buildPlanBundleConfirmationBlock(
  draft: any, workoutCandidate: any, actionId: string, risk: string, expiresAt: Date, nutritionPreview: NutritionPreview = null,
  legacyCycle: LegacyCycle = null,
): AgentBlock {
  const phaseCount = Array.isArray(draft?.phases) ? draft.phases.length : 0;
  const totalWeeks = Array.isArray(draft?.phases)
    ? draft.phases.reduce((sum: number, p: any) => {
        const start = new Date(p.plannedStartAt).getTime();
        const end = new Date(p.plannedEndAt).getTime();
        return sum + (Number.isFinite(start) && Number.isFinite(end) ? Math.round((end - start) / (7 * 86_400_000)) : 0);
      }, 0)
    : 0;
  return {
    type: "ACTION_CONFIRMATION", actionId, kind: "CREATE_PLAN_BUNDLE", risk,
    title: "Tạo lộ trình + chương trình tập + dinh dưỡng",
    summary: {
      roadmapSummary: draft?.summary ?? null,
      phaseCount, totalWeeks,
      // What the user is actually confirming, phase by phase (user test 2026-11-08: "khi cập nhật lộ trình mà tôi không biết
      // chi tiết lộ trình đó như thế nào thì làm sao user xác nhận được" — the card only showed "4 giai đoạn · 20 tuần").
      phases: Array.isArray(draft?.phases)
        ? draft.phases.map((p: any, i: number) => {
            // bản nháp đã lưu mang plannedStartAt/plannedEndAt (không phải plannedDurationWeeks của bộ sinh)
            const start = new Date(p?.plannedStartAt).getTime(), end = new Date(p?.plannedEndAt).getTime();
            const datedWeeks = Number.isFinite(start) && Number.isFinite(end) ? Math.round((end - start) / (7 * 86_400_000)) : null;
            const fmt = (t: number) => new Date(t).toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Asia/Ho_Chi_Minh" });
            return {
              index: i + 1,
              name: String(p?.name ?? ""),
              typeLabel: ROADMAP_PHASE_LABEL_VI[String(p?.phaseType)] ?? null,
              weeks: Number.isFinite(Number(p?.plannedDurationWeeks)) ? Number(p.plannedDurationWeeks) : datedWeeks,
              dateRange: Number.isFinite(start) && Number.isFinite(end) ? `${fmt(start)} – ${fmt(end)}` : null,
              reason: typeof p?.reason === "string" ? p.reason : null,
            };
          })
        : [],
      reasoningSummary: typeof draft?.reasoningSummary === "string" ? draft.reasoningSummary : null,
      assumptions: Array.isArray(draft?.assumptions) ? draft.assumptions.filter((a: unknown) => typeof a === "string").slice(0, 5) : [],
      warnings: Array.isArray(draft?.warnings) ? draft.warnings.filter((w: unknown) => typeof w === "string").slice(0, 5) : [],
      workoutName: workoutCandidate?.name ?? null,
      workoutDaysPerWeek: workoutCandidate?.daysPerWeek ?? null,
      // Các con số mà việc xác nhận sẽ thực sự ghi (cùng engine với bootstrapNutrition của bundle: /nutrition/target-preview: goal ACTIVE có sẵn được giữ, không thì dùng khuyến nghị onboarding xác định).
      // Hiển thị để người dùng biết "(3) tạo mục tiêu dinh dưỡng" nghĩa là gì trước khi xác nhận (2026-11-09).
      nutritionPreview: nutritionPreview
        ? { kept: nutritionPreview.status === "ACTIVE_GOAL", calories: Math.round(nutritionPreview.calories), protein: Math.round(nutritionPreview.protein), carbs: Math.round(nutritionPreview.carbs), fat: Math.round(nutritionPreview.fat) }
        : null,
      legacyCycle: legacyCycle
        ? { name: legacyCycle.name, startDate: legacyCycle.startDate ? new Date(legacyCycle.startDate).toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Asia/Ho_Chi_Minh" }) : null }
        : null,
    },
    expiresAt: expiresAt.toISOString(),
    // (the old "thay thế lộ trình đang hoạt động nếu có" was untrue: activation refuses a second ACTIVE roadmap — proposePlanBundle now checks first)
    // (the legacy cycle that confirming closes is its own line on the card: summary.legacyCycle)
    note: (workoutCandidate
      ? "Xác nhận sẽ: (1) tạo và kích hoạt lộ trình mới này, (2) áp dụng chương trình tập bên trên (thay lịch tập chưa hoàn thành), (3) tạo mục tiêu dinh dưỡng thật dựa trên hồ sơ/InBody hiện tại của bạn. Đây là thay đổi thật trên hệ thống."
      : "Xác nhận sẽ: (1) tạo và kích hoạt lộ trình mới này, (2) tạo mục tiêu dinh dưỡng thật dựa trên hồ sơ/InBody hiện tại của bạn. Chưa có chương trình tập mẫu phù hợp — sau khi xác nhận, nhắn “Tạo lịch tập cho tôi” để mình tạo lịch riêng. Đây là thay đổi thật trên hệ thống.").replace("Xác nhận sẽ: (1)", legacyCycle ? "Xác nhận sẽ: (0) kết thúc chu kỳ tập đang chạy nêu trên, (1)" : "Xác nhận sẽ: (1)"),
  };
}

async function ownSession(identity: AgentIdentity, sessionId: string) {
  const session = await prisma.chatSession.findFirst({ where: { id: sessionId, userId: identity.userId, archivedAt: null } });
  if (!session) throw fail("Conversation not found", 404);
}

// CREATE_WORKOUT_PLAN (docs/standalone-workout-workflow-design.md): dùng lại ĐÚNG pipeline xác định mà SAVE_GENERATED_PLAN đã tin cậy (intentRouter -> inputParser -> recommendationEngine -> searchExerciseByName) qua một nơi gọi mới,
// không phải cơ chế sinh mới. Phần mới thực sự duy nhất là bước cắt độ dài buổi tập xác định, có giới hạn: recommendation_engine.ts không bao giờ dùng thời lượng, nên slot `sessionMinutes` nếu không có sẽ bị bỏ qua lặng lẽ.
const MINUTES_PER_EXERCISE_ESTIMATE = 8; // warm-up + working sets + rest + transition — deliberately conservative so trimming errs toward a SHORTER session than requested, never longer
function trimDayForSessionMinutes<T extends { exercises: Array<Record<string, unknown>> }>(day: T, sessionMinutes: number): T {
  const maxExercises = Math.max(3, Math.floor(sessionMinutes / MINUTES_PER_EXERCISE_ESTIMATE));
  if (day.exercises.length <= maxExercises) return day;
  return { ...day, exercises: day.exercises.slice(0, maxExercises).map((e, i) => ({ ...e, order: i + 1 })) };
}

function parseExercisesPerSessionRevision(normalizedText: string): number | null {
  const match = normalizedText.match(
    /\b(?:nang|tang|doi|chinh|giam|rut|them|muon)?\s*(?:len|xuong|thanh|con)?\s*(\d{1,2})\s*(?:bai tap|bai)\s*(?:\/|moi|cho|tren|trong)?\s*(?:1|mot)?\s*(?:ngay|buoi|thu\s*[2-7]|t[2-7]|chu nhat|cn)\b/,
  ) ?? normalizedText.match(/\b(?:moi|1|mot|thu\s*[2-7]|t[2-7]|chu nhat|cn)\s*(?:ngay|buoi)?\s*(?:co|gom|la|khoang)?\s*(\d{1,2})\s*(?:bai tap|bai)\b/);
  if (!match) return null;
  const count = Number(match[1]);
  return Number.isInteger(count) && count > 0 ? count : null;
}

function parseRevisionWeekday(normalizedText: string): number | null {
  const m = normalizedText.match(/\b(?:thu\s*([2-7])|t([2-7])|chu nhat|cn)\b/);
  if (!m) return null;
  const n = Number(m[1] ?? m[2]);
  return Number.isInteger(n) ? n - 1 : 0;
}

/**
 * Resolve bản nháp xác định của recommendation_engine.ts thành weeklySchedule có thể lưu, theo đúng cách proposeSaveGeneratedPlan resolve tên bài -> Exercise.id chuẩn (không bao giờ có chuỗi thô lọt vào schedule trả về:
 * bài không khớp bị bỏ, không bao giờ lưu dạng text). Câu hỏi tiếng Việt tổng hợp được đưa qua CÙNG intentRouter/inputParser mà đường chat hiện có đã dùng (regex nhận dấu của intentRouter mới là thứ quyết định việc định tuyến:
 * xem comment của proposeSaveGeneratedPlan), không phải một cài đặt định tuyến/sinh thứ hai song song.
 */
// M7 (khắc phục sản phẩm AI Coach): nhãn thứ trong tuần của bản xem trước và ngày mà fitness-service thực sự xếp lịch phải là CÙNG một thứ. Endpoint import ghép `selectedWeekdays[i]` (getUTCDay của JS: 0=Chủ nhật..6) với ngày
// chương trình thứ i; nếu thiếu, nó xếp các ngày vào những ngày liên tiếp từ ngày bắt đầu (hiện Thứ 2/4/6 -> lưu Thứ 6/7/CN).
const weekdayLabel = (w: number) => (w === 0 ? "Chủ nhật" : `Thứ ${w + 1}`);
const weekOrder = (w: number) => (w + 6) % 7; // Monday first, Sunday last
function parseLabelWeekday(label: string): number | null {
  const m = normalizeAgentText(label).match(/^(?:thu\s*([2-7])|chu nhat|cn)\b/);
  if (!m) return null;
  return m[1] ? Number(m[1]) - 1 : 0;
}
const DEFAULT_WEEKDAY_SPREAD: Record<number, number[]> = { 1: [1], 2: [1, 4], 3: [1, 3, 5], 4: [1, 2, 4, 5], 5: [1, 2, 3, 4, 5], 6: [1, 2, 3, 4, 5, 6], 7: [1, 2, 3, 4, 5, 6, 0] };
/** Agent/profile đánh số ngày 1=Thứ 2..7=CN; import/JS dùng 0=CN..6. */
const agentDaysToWeekdays = (days: unknown): number[] | undefined =>
  Array.isArray(days) && days.length ? days.map((d: number) => (d === 7 ? 0 : d)) : undefined;

function resolveSelectedWeekdays(schedule: any[], preferred?: number[]): number[] {
  const n = schedule.length;
  if (preferred && preferred.length === n && new Set(preferred).size === n) return [...preferred].sort((a, b) => weekOrder(a) - weekOrder(b));
  const parsed = schedule.map((d: any) => parseLabelWeekday(d.day));
  if (parsed.every((w) => w !== null) && new Set(parsed).size === n) return parsed as number[];
  return DEFAULT_WEEKDAY_SPREAD[n] ?? DEFAULT_WEEKDAY_SPREAD[7].slice(0, n);
}
/** Viết lại nhãn thứ ở đầu mỗi ngày để người dùng đọc đúng cái sẽ được xếp lịch. */
function applyWeekdayLabels(schedule: any[], weekdays: number[]): any[] {
  return schedule.map((d: any, i: number) => ({
    ...d, day: `${weekdayLabel(weekdays[i])} ${String(d.day).replace(/^(?:Thứ\s*\d|Chủ nhật|CN)\s*/i, "").trim()}`.trim(),
  }));
}
// Phase 3 Batch 2 (docs/ai-product/phase3-batch2-unified-turn.md): vết cấu trúc chỉ để chẩn đoán của việc hiểu lượt chuẩn tắc. Không bao giờ ghi nội dung tin nhắn thô, không ghi đầy đủ giá trị thực thể (cùng kỷ luật với
// các sự kiện ci_global_trace/ci_v2_turn hiện có). Được bọc để lỗi log không bao giờ ảnh hưởng lượt thật: bản thân hàm này không có thẩm quyền gì.
function logTurnUnderstanding(correlationId: string | undefined, identity: AgentIdentity, sessionId: string, u: UnifiedTurnUnderstanding): void {
  try {
    logger.info({
      correlationId, userId: identity.userId, sessionId,
      primaryIntent: u.primaryIntent, domain: u.domain, routeClassKind: u.routeClass.kind,
      interpretationSource: u.interpretationSource, confidence: u.confidence,
      hasCorrection: u.corrections.length > 0, hasReference: u.references.length > 0,
      ambiguityCount: u.ambiguity.length, mutationIntent: u.mutationIntent,
    }, "turn_understanding");
  } catch {
    // chỉ để chẩn đoán
  }
}
// Phase 3 Batch 3: chỉ để chẩn đoán, cùng kỷ luật với logTurnUnderstanding ở trên: không ghi tin nhắn thô, không giá trị thực thể. Ghi cho MỌI lượt MULTI bất kể trạng thái feature flag (quan sát bóng theo mặc định), không thành phần nào phía sau đọc lại.
function logBoundedTurnPlan(correlationId: string | undefined, identity: AgentIdentity, sessionId: string, plan: BoundedTurnPlan): void {
  try {
    logger.info({
      correlationId, userId: identity.userId, sessionId,
      compositionType: plan.compositionType, readCount: plan.reads.length, hasRecommendation: !!plan.recommendation,
      supported: plan.supported, reasonUnsupported: plan.reasonUnsupported, handledBy: plan.handledBy,
    }, "bounded_turn_plan");
  } catch {
    // chỉ để chẩn đoán
  }
}
const todayHcm = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date());
/** Cùng quy tắc với nextDateForWeekday(start, weekday, 0) của fitness-service. */
function firstDateForWeekday(startDate: string, weekday: number): string {
  const d = new Date(`${startDate}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + ((weekday - d.getUTCDay() + 7) % 7));
  return d.toISOString().slice(0, 10);
}

// Phase 2 (docs/research/workout-plan-bpm, FR09/EX03/AC25/AC09): đóng khoảng trống đã nêu tên "tương thích thiết bị được kiểm quá muộn": bước nhận biết thiết bị duy nhất trước đây chạy trên chuỗi profile tự do với từ điển tên cứng
// (filterExercisesByEquipment của recommendation_engine.ts), trước khi có exerciseId chuẩn. Hàm này kiểm lại bản nháp ĐÃ RESOLVE với các dòng UserEquipment THẬT của người dùng, qua đúng planEquipmentValidatorService.validate
// mà fitness-service đã chạy lúc xác nhận (validateAiPlanExerciseEquipment): dùng lại, không viết lại; và sửa vi phạm bằng đúng dịch vụ thay thế mà UI "Đổi bài tập" đang dùng. Kiểm tra lúc xác nhận không đổi và vẫn là chốt chặn cứng (phòng thủ nhiều lớp, không thay thế).
async function applyEquipmentFiltering(identity: AgentIdentity, weeklySchedule: any[]): Promise<{
  weeklySchedule: any[]; equipmentSubstitutedCount: number; equipmentDroppedCount: number; equipmentValidationUnavailable: boolean;
}> {
  if (!weeklySchedule.length) return { weeklySchedule, equipmentSubstitutedCount: 0, equipmentDroppedCount: 0, equipmentValidationUnavailable: false };
  let validation: { valid: boolean; violations: Array<{ exerciseId: string }>; skippedNoUserEquipment: boolean } | null = null;
  try {
    validation = await fitnessAgentDeps.tools.validatePlanEquipment(identity, weeklySchedule);
  } catch {
    // Kiểm tra lúc xác nhận (downstream) vẫn là chốt chặn cứng cho việc LƯU: kiểm tra lúc soạn nháp lỗi ở đây không bao giờ gây lưu không an toàn. Nhưng cũng không được trình bày cho người dùng là "đã kiểm, không vấn đề" (N4):
    // equipmentValidationUnavailable cho nơi gọi thêm cảnh báo trung thực, không chặn (cùng mẫu khoảng trống được công bố mà workoutSafetyWarnings đã dùng), không khẳng định tương thích một cách lặng lẽ.
    return { weeklySchedule, equipmentSubstitutedCount: 0, equipmentDroppedCount: 0, equipmentValidationUnavailable: true };
  }
  if (!validation || validation.valid || validation.skippedNoUserEquipment || !validation.violations.length) {
    return { weeklySchedule, equipmentSubstitutedCount: 0, equipmentDroppedCount: 0, equipmentValidationUnavailable: false };
  }
  const violatingIds = new Set(validation.violations.map((v) => v.exerciseId));
  let equipmentSubstitutedCount = 0;
  let equipmentDroppedCount = 0;
  const updatedDays = await Promise.all(weeklySchedule.map(async (day: any) => {
    // Theo dõi mọi exerciseId đã có trong NGÀY NÀY (bài gốc + bài thay thế đã chọn trước đó trong cùng vòng lặp) để một lần sửa không bao giờ đưa bài trùng vào một ngày.
    const usedIds = new Set<string>(day.exercises.map((e: any) => e.exerciseId));
    const keptExercises: any[] = [];
    for (const exercise of day.exercises) {
      if (!violatingIds.has(exercise.exerciseId)) { keptExercises.push(exercise); continue; }
      const substitute = await fitnessAgentDeps.tools.getExerciseSubstitute(identity, exercise.exerciseId, [...usedIds]);
      if (substitute) {
        equipmentSubstitutedCount += 1;
        usedIds.add(substitute.id);
        keptExercises.push({ ...exercise, exerciseId: substitute.id, name: substitute.exerciseName });
      } else {
        equipmentDroppedCount += 1;
      }
    }
    return { ...day, exercises: keptExercises };
  }));
  return { weeklySchedule: updatedDays.filter((d: any) => d.exercises.length > 0), equipmentSubstitutedCount, equipmentDroppedCount, equipmentValidationUnavailable: false };
}

async function generateWorkoutDraft(
  identity: AgentIdentity, profile: any, daysPerWeek: number, sessionMinutes: number, preferredWeekdays?: number[],
): Promise<{ weeklySchedule: any[]; selectedWeekdays: number[]; unmatchedCount: number; equipmentSubstitutedCount: number; equipmentDroppedCount: number; equipmentValidationUnavailable: boolean }> {
  const syntheticQuestion = `Tạo lịch tập ${daysPerWeek} buổi mỗi tuần cho tôi`;
  const routedIntent = intentRouter.route(syntheticQuestion, profile);
  const parsedInput = inputParser.parse(syntheticQuestion, profile);
  parsedInput.routeIntent = routedIntent.intent;
  parsedInput.goalHint = routedIntent.goalHint || parsedInput.goalHint;
  parsedInput.parsedTrainingDays = daysPerWeek; // the resolved slot value is authoritative, not whatever the synthesized text happens to re-parse to
  const recommendation = recommendationEngine.recommend(profile, parsedInput, "vi");
  const rawDays = (recommendation.workoutPlan?.days ?? []).map((d: any) => trimDayForSessionMinutes(d, sessionMinutes));
  const uniqueNames = [...new Set(rawDays.flatMap((d: any) => d.exercises.map((e: any) => e.name)))] as string[];
  const resolutions = new Map<string, { id: string; exerciseName: string } | null>();
  await Promise.all(uniqueNames.map(async name => {
    resolutions.set(name, await fitnessAgentDeps.tools.searchExerciseByName(identity, name).catch(() => null));
  }));
  let unmatchedCount = 0;
  const resolvedSchedule = rawDays.map((day: any) => ({
    day: day.day, goal: day.goal,
    exercises: day.exercises.flatMap((e: any) => {
      const match = resolutions.get(e.name);
      if (!match) { unmatchedCount += 1; return []; }
      return [{ exerciseId: match.id, name: match.exerciseName, order: e.order, sets: e.sets, reps: e.reps, restSeconds: e.restSeconds, note: e.note }];
    }),
  })).filter((d: any) => d.exercises.length > 0);
  const { weeklySchedule, equipmentSubstitutedCount, equipmentDroppedCount, equipmentValidationUnavailable } = await applyEquipmentFiltering(identity, resolvedSchedule);
  const selectedWeekdays = resolveSelectedWeekdays(weeklySchedule, preferredWeekdays);
  return {
    weeklySchedule: applyWeekdayLabels(weeklySchedule, selectedWeekdays), selectedWeekdays, unmatchedCount,
    equipmentSubstitutedCount, equipmentDroppedCount, equipmentValidationUnavailable,
  };
}

const EQUIPMENT_VALIDATION_UNAVAILABLE_WARNING =
  "Mình chưa kiểm tra được lịch này có đúng thiết bị bạn có không (hệ thống kiểm tra thiết bị tạm thời lỗi). Khi bạn xác nhận, hệ thống sẽ tự kiểm tra lại và có thể cần đổi bài nếu không phù hợp.";

function workoutSafetyWarnings(profile: any): string[] {
  // Hiện chưa có bộ kiểm chấn thương/trình độ dùng lại được cho plan workout do AI SINH (chỉ có cho việc CHỌN TEMPLATE: xem cổng candidates() của agent-program.service.ts); hàm này phản chiếu cách xử lý cảnh báo mềm của chính
  // roadmap-draft.service.ts với đúng tín hiệu đó thay vì bịa cơ chế an toàn cạnh tranh thứ hai. Không bao giờ chặn cứng: là khoảng trống được công bố, không bị bỏ qua lặng lẽ.
  const warnings: string[] = [];
  if (profile.safetyScreeningStatus === "FOLLOW_UP_SUGGESTED") {
    warnings.push("Hồ sơ của bạn có gợi ý cần theo dõi thêm về sức khỏe — cân nhắc tham khảo ý kiến chuyên gia trước khi tăng cường độ tập.");
  }
  // M5: profileExtractor ánh xạ UserProfile.injuries sang profile.training.injuries (profile_extractor.ts); không có profile.injuries cấp trên cùng.
  const injuries: string[] = profile.training?.injuries ?? profile.injuries ?? [];
  if (Array.isArray(injuries) && injuries.length > 0) {
    warnings.push(`Bạn đã báo cáo chấn thương/đau: ${injuries.join(", ")}. Lịch tập này CHỈ có cảnh báo, chưa tự động loại bỏ bài tập theo từng chấn thương cụ thể (khác với việc chọn chương trình có sẵn, vốn có bộ lọc chống chỉ định) — hãy tự điều chỉnh hoặc nhắn cho mình biết bài nào cần đổi.`);
  }
  if (profile.experienceLevel === "BEGINNER") {
    warnings.push("Lịch tập tạo bằng AI không lọc bài theo trình độ như khi chọn chương trình có sẵn — người mới nên bắt đầu nhẹ ở các bài kỹ thuật cao (ví dụ deadlift).");
  }
  return warnings;
}

function buildWorkoutPlanPreviewBlock(
  actionId: string, risk: string, expiresAt: Date,
  payload: { goal?: string | null; sessionMinutes: number; weeklySchedule: any[]; selectedWeekdays?: number[]; exclusions?: string[] },
  extraWarnings: string[] = [],
): AgentBlock {
  const start = todayHcm();
  const weekdays = payload.selectedWeekdays;
  const previewExercises = (items: unknown) => (Array.isArray(items) ? items : [])
    .map((e: any) => {
      const rawName = e?.name ?? e?.exerciseName ?? e?.exercise?.exerciseName ?? e?.exerciseNameSnapshot;
      const name = typeof rawName === "string" ? rawName.trim() : "";
      if (!name) return null;
      return {
        name,
        sets: e.sets ?? e.targetSets ?? null,
        reps: e.reps ?? e.targetReps ?? null,
        restSeconds: e.restSeconds ?? e.rest_seconds ?? null,
      };
    })
    .filter((e): e is { name: string; sets: unknown; reps: unknown; restSeconds: unknown } => e !== null);
  return {
    type: "WORKOUT_PLAN_PREVIEW", actionId, kind: "CREATE_WORKOUT_PLAN", risk,
    title: "Lịch tập do AI Coach tạo",
    goal: payload.goal ?? null, daysPerWeek: payload.weeklySchedule.length, sessionMinutes: payload.sessionMinutes,
    // firstDate = ngày lịch đầu tiên mà ngày này thực sự sẽ được xếp lịch (cùng quy tắc nextDateForWeekday với endpoint import).
    days: payload.weeklySchedule.map((d: any, i: number) => ({ day: d.day, goal: d.goal, firstDate: weekdays && weekdays.length === payload.weeklySchedule.length ? firstDateForWeekday(start, weekdays[i]) : null, exercises: previewExercises(d.exercises) })),
    warnings: extraWarnings,
    exclusions: payload.exclusions ?? [],
    expiresAt: expiresAt.toISOString(),
    note: "Bạn có thể yêu cầu chỉnh sửa trực tiếp trong đoạn chat (ví dụ \"Đổi squat\", \"Tôi không có máy cable\", \"Buổi tập ngắn xuống 45 phút\", \"Tôi tập được thứ 3, 5, 7\") trước khi lưu. Xác nhận sẽ lưu lịch tập này vào hệ thống, thay thế lịch chưa hoàn thành hiện tại.",
  };
}

// Bộ trích từ khoá cục bộ nhỏ cho yêu cầu sửa nhắm vào tên bài ("Đổi squat.", "Tôi không muốn deadlift.", "Tôi không có máy cable."): bỏ cụm dẫn, chừa danh từ mà người dùng thực sự nêu, rồi khớp theo chuỗi con với tên bài đã resolve
// của chính bản nháp HIỆN TẠI (không bao giờ với text catalog tuỳ ý) trong tryReviseWorkoutPlanDraft. Cố ý đơn giản/có giới hạn thay vì bộ trích LLM: cùng tiền lệ "xác định trước" của slot-values.ts.
/**
 * Yêu cầu đổi về THỰC PHẨM (món, bữa, thực đơn, nguyên liệu) mà không có dấu hiệu bài tập. Văn bản đã gấp dấu. Chỉ dùng để giữ guard đổi-bài-tập không bắt các lượt về thực phẩm; lượt mơ hồ có nêu một bài tập vẫn ở miền bài tập.
 */
export function isFoodDomainSwap(message: string): boolean {
  const s = normalizeAgentText(message);
  const food = /\b(?:mon(?: an)?|thuc an|do an|thuc don|bua(?: sang| trua| toi| phu)?|com|bun|pho|mien|chao|xoi|banh mi|uc ga|thit|ca hoi|ca|trung|sua|rau|trai cay|hoa qua|yen mach|khoai|dau phu|dau hu|nuoc ep)\b/.test(s);
  const exercise = /\b(?:bai(?: tap)?|squat|deadlift|press|curl|row|lunge|plank|push ?up|pull ?up|chong day|keo xa|hip thrust|bench|ta don|ta don|ta dong|ta|may|cable|giao an|lich tap|buoi tap)\b/.test(s);
  return food && !exercise;
}

export function extractExerciseRevisionKeyword(rawMessage: string): string | null {
  // M6: các cụm dẫn DÀI NHẤT đứng TRƯỚC: alternation đơn cũ (`khong|khong the|khong co|khong muon`) để "khong" ngắn hơn thắng, nên "co"/"muon" còn sót làm từ khoá được trích.
  const s = normalizeAgentText(rawMessage)
    .replace(/[.,!?]/g, " ")
    .replace(/\bkhong\s+(?:co|muon|thich|can|dung|the|tap|choi)\b/g, " ")
    .replace(/\b(?:khong|tranh|kieng|bo|doi|thay the|thay|loai bo|loai|xoa|hay|xin|giup|nhe|nha|di|voi)\b/g, " ")
    .replace(/\b(?:toi|ban|minh|hien|dang)\b/g, " ")
    .replace(/\b(?:thiet bi|dung cu|may|bai tap|bai|cai|nay|do|ay|kia|ke hoach|chuong trinh|lich tap|buoi tap|lich)\b/g, " ")
    // "bang" ("thay X bằng Y" = "replace X with Y") là từ nối, không bao giờ là một phần tên bài: nếu không bỏ nó, một yêu cầu thay thế hợp lệ như "thay thế bằng Single Arm Cable Row" để lại "bang single arm cable row" (5 từ), làm vượt lưới an toàn đếm từ bên dưới dù yêu cầu hoàn toàn đúng.
    .replace(/\bbang\b/g, " ")
    // Lỗi thật 2026-10-23: "hãy cập nhật cho toàn bộ lịch tập" (một chỉ dẫn mà hàm này không có handler, hoàn toàn không phải loại trừ bài tập) lọt qua mọi bộ lọc phía trên và được trả nguyên làm "từ khoá": nơi gọi rồi tự tin nói với người dùng
    // rằng sẽ "tránh cap nhat cho toan lich tap" trong workout của họ, câu trả lời vô nghĩa và gây rối (đã xác nhận trực tiếp). Đây là các từ chỉ dẫn/lượng từ phổ biến không bao giờ là một phần tên bài thật, bị bỏ vì cùng lý do với "doi"/"thay" ở trên.
    .replace(/\b(?:cap nhat|toan bo|toan|tat ca|sua|chinh sua|chinh|lam lai|tao lai|lai|cho)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length < 3) return null;
  // Bản thân lịch/plan không bao giờ là đích loại trừ hợp lệ: "lịch tập", "kế hoạch", "chương trình" là thứ người dùng đang sửa, không phải thứ họ muốn loại ra. Nếu không, một chỉ dẫn mà hàm này không hiểu ("cập nhật cho toàn bộ lịch tập") vẫn có thể
  // còn lại đúng các từ meta này sau mọi lần bỏ stop-word phía trên, đủ ngắn để lọt qua giới hạn số từ bên dưới (đã xác nhận trực tiếp: rút gọn thành "lịch tập").
  if (/^(?:lich|lich tap|buoi tap|ke hoach|chuong trinh|tap)$/.test(s)) return null;
  // Tên bài thật được nhắc trong chat thì ngắn ("deadlift", "cable row", "single arm cable row"), không bao giờ là câu chỉ dẫn dài còn sót. Giới hạn số từ là lưới an toàn chung (không chỉ cho cụm cụ thể ở trên): khi chừng này từ còn sót
  // sau mọi lần bỏ stop-word đã biết, tin nhắn gần như chắc chắn là thứ hàm này chưa từng được thiết kế xử lý, và nơi gọi nên nói "tôi không hiểu" qua nhánh dự phòng thường thay vì hàm này tự tin bịa ra một cách diễn giải loại trừ bài.
  if (s.split(" ").length > 4) return null;
  return s;
}

const exerciseTokens = (name: string) => normalizeAgentText(name).split(/[^a-z0-9]+/).filter(Boolean).map((t) => t.replace(/s$/, ""));
/**
 * Khớp theo token nguyên (mọi token của từ khoá là token của tên bài): "deadlift" khớp CẢ "Deadlift" và "Romanian Deadlift"; "cable" khớp mọi bài cable; "squat" không bao giờ khớp một chuỗi con không liên quan.
 */
function exerciseMatchesKeyword(name: string, keyword: string): boolean {
  const have = new Set(exerciseTokens(name));
  const want = exerciseTokens(keyword);
  return want.length > 0 && want.every((t) => have.has(t));
}
const violatesAnyExclusion = (name: string, exclusions: string[]) => exclusions.some((k) => exerciseMatchesKeyword(name, k));

/**
 * Tìm bài thay thế mà chính nó không vướng một loại trừ đang hiệu lực (ví dụ yêu cầu "không cable" không được trả lời bằng một bài cable khác).
 */
async function findAllowedSubstitute(
  identity: AgentIdentity, exerciseId: string, excludeIds: string[], exclusions: string[],
): Promise<{ id: string; exerciseName: string } | null> {
  const exclude = [...excludeIds];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const sub = await fitnessAgentDeps.tools.getExerciseSubstitute(identity, exerciseId, exclude);
    if (!sub) return null;
    if (!violatesAnyExclusion(sub.exerciseName, exclusions)) return sub;
    exclude.push(sub.id);
  }
  return null;
}

// Dùng lại cách khớp từ khoá nhóm cơ tiếng Việt của intentRouter (inferMuscleGroup) thay vì bản đồ từ khoá cạnh tranh thứ hai: bảng này chỉ nối gợi ý ĐÃ TÍNH đó với nhãn ngày/mục tiêu của chính engine xác định (ví dụ "Thứ 4 (Legs A)" /
// "Tứ đầu + Gân khoeo + Mông + Bắp chân"), do recommendation_engine.ts cứng, và không thành phần phía trước nào ánh xạ.
const MUSCLE_GROUP_DAY_RE: Partial<Record<string, RegExp>> = {
  legs: /legs|lower|chan|dui|mong|tu dau|gan kheo|gan khoeo/,
  chest: /push|chest|nguc/,
  back: /pull|back|lung/,
  shoulders: /shoulder|vai/,
  core: /core|bung/,
  biceps: /biceps|tay truoc/,
  triceps: /triceps|tay sau/,
};

async function substituteMatchingExercises(
  identity: AgentIdentity, weeklySchedule: any[], keywords: string[], exclusions: string[] = keywords,
): Promise<{ weeklySchedule: any[]; changedCount: number; droppedCount: number }> {
  let changedCount = 0, droppedCount = 0;
  const days = await Promise.all(weeklySchedule.map(async (day: any) => {
    const exercises = await Promise.all(day.exercises.map(async (e: any) => {
      if (!violatesAnyExclusion(e.name, keywords)) return e;
      const otherIdsSameDay = day.exercises.map((x: any) => x.exerciseId).filter((id: string) => id !== e.exerciseId);
      const sub = await findAllowedSubstitute(identity, e.exerciseId, [e.exerciseId, ...otherIdsSameDay], exclusions);
      if (sub) { changedCount += 1; return { ...e, exerciseId: sub.id, name: sub.exerciseName }; }
      droppedCount += 1; return null;
    }));
    const kept = exercises.filter((e): e is NonNullable<typeof e> => e !== null).map((e: any, i: number) => ({ ...e, order: i + 1 }));
    return { ...day, exercises: kept };
  }));
  return { weeklySchedule: days.filter((d: any) => d.exercises.length > 0), changedCount, droppedCount };
}

// "Cho phương án khác." — broad, best-effort resubstitution via the SAME
// granular exerciseSubstitutionService the live "Đổi bài tập" workout UI
// already uses (never recommendation_engine.ts's own coarser 3-tier
// equipment substitution — see docs/standalone-workout-workflow-audit.md).
async function substituteAllExercises(identity: AgentIdentity, weeklySchedule: any[], exclusions: string[] = []): Promise<{ weeklySchedule: any[]; changedCount: number }> {
  let changedCount = 0;
  const days = await Promise.all(weeklySchedule.map(async (day: any) => {
    const exercises = await Promise.all(day.exercises.map(async (e: any) => {
      const otherIdsSameDay = day.exercises.map((x: any) => x.exerciseId).filter((id: string) => id !== e.exerciseId);
      const sub = await findAllowedSubstitute(identity, e.exerciseId, [e.exerciseId, ...otherIdsSameDay], exclusions);
      if (!sub) return e;
      changedCount += 1;
      return { ...e, exerciseId: sub.id, name: sub.exerciseName };
    }));
    return { ...day, exercises };
  }));
  return { weeklySchedule: days, changedCount };
}

// CREATE_NUTRITION_PLAN (docs/standalone-nutrition-workflow-design.md): dùng lại CÙNG pipeline REST mà wizard dinh dưỡng đã tin cậy (conversationService.queueNutritionPlanGeneration -> job BullMQ -> conversationRepository.findNutritionPlanById ->
// requestService("fitness", "/nutrition/from-ai-plan")), gọi như hàm thường trong tiến trình vì workflow này nằm CÙNG service với các hàm đó: không có vòng HTTP tới chính nó. Điểm kiến trúc thật sự khó: việc sinh là job bất đồng bộ
// (khác bộ sinh đồng bộ của CREATE_WORKOUT_PLAN), nên vòng đời "GENERATING -> PREVIEW" của bản nháp được theo dõi hoàn toàn trong payload của chính FitnessAgentAction, được poll ở lượt KẾ của người dùng: không đổi máy trạng thái của orchestrator.
//
// Khoảng trống thật, được công bố, tìm thấy khi audit endpoint REST "adjust" (plan.controller.ts::adjustNutritionPlan): nó truyền chữ chỉnh sửa của người dùng dưới dạng `notes`, nhưng NutritionPlanJobDataSchema (nutrition.processor.ts) không có trường
// `notes` nào: chữ đó bị bỏ lặng lẽ trước khi tới prompt LLM. Vòng sửa qua chat này KHÔNG dùng lại đường `notes` hỏng đó; mọi ràng buộc đã trích bên dưới đi qua `restrictions`, mà nutrition.processor.ts thực sự đưa vào prompt dưới dạng "Hạn chế bắt buộc: ...".
// Xem docs/standalone-nutrition-workflow-audit.md.
type NutritionPlanDriftSnapshot = {
  status: "STALE_GOAL_CHANGED" | "MACRO_MISMATCH";
  programName?: string;
  programCalories?: number | null;
  goalCalories: number;
  mismatchedFields: string[];
};
type NutritionTargetSnapshot = {
  source: "ACTIVE_GOAL" | "COMPUTED";
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  goalId?: string;
  planDrift?: NutritionPlanDriftSnapshot;
};
type NutritionDraftPayload = {
  planId: string; jobId: string; phase: "GENERATING" | "PREVIEW" | "FAILED";
  mealsPerDay: number; goal: string | null;
  constraints: NutritionConstraintSet; target: NutritionTargetSnapshot;
  cuisineCountry?: string | null;
  vietnameseRegion?: "BAC" | "TRUNG" | "NAM" | null;
  content?: any; contentHash?: string; lastTouchedAt?: string;
  // Bản ghi idempotency của lần sửa ĐÃ ÁP gần nhất (chỉ đặt khi client gửi request id): cho phép nhận ra một lần phát lại của đúng request đó TRƯỚC khi bất kỳ chỉ dẫn tương đối nào ("thêm bữa") bị áp lại lên trạng thái đã sửa.
  revisionRequestId?: string; revisionFingerprint?: string;
};

const MISSING_PROFILE_FIELD_VI: Record<string, string> = {
  weightKg: "cân nặng", heightCm: "chiều cao", age: "tuổi", gender: "giới tính", goal: "mục tiêu", activityLevel: "mức vận động",
};
const hashNutritionContent = (content: unknown) => createHash("sha256").update(JSON.stringify(content ?? null)).digest("hex");
const sameTarget = (a: NutritionTargetSnapshot, b: NutritionTargetSnapshot) =>
  a.calories === b.calories && a.protein === b.protein && a.carbs === b.carbs && a.fat === b.fat;

function summarizeNutritionPlanDrift(activeState: any): NutritionPlanDriftSnapshot | undefined {
  if (!activeState || (activeState.status !== "MACRO_MISMATCH" && activeState.status !== "STALE_GOAL_CHANGED")) return undefined;
  const goalCalories = Math.round(Number(activeState.activeGoal?.calories ?? 0));
  if (!goalCalories) return undefined;
  return {
    status: activeState.status,
    programName: typeof activeState.activeProgram?.name === "string" ? activeState.activeProgram.name : undefined,
    programCalories: typeof activeState.activeProgram?.dailyCaloriesTarget === "number"
      ? Math.round(activeState.activeProgram.dailyCaloriesTarget)
      : null,
    goalCalories,
    mismatchedFields: Array.isArray(activeState.mismatches)
      ? activeState.mismatches.map((m: any) => String(m?.field ?? "")).filter(Boolean)
      : [],
  };
}

function nutritionPlanDriftSentence(target: NutritionTargetSnapshot): string {
  const drift = target.planDrift;
  if (!drift) return "";
  const current = `${target.calories} kcal, P${target.protein}g C${target.carbs}g F${target.fat}g`;
  const oldPlan = drift.programCalories ? `${drift.programCalories} kcal` : "moc calo cu";
  if (drift.status === "MACRO_MISMATCH") {
    const fields = drift.mismatchedFields.length ? ` (lech ${drift.mismatchedFields.join(", ")})` : "";
    return `Luu y: thuc don dang ap dung hien tai van theo ${oldPlan}${fields}, con muc tieu dinh duong hien tai la ${current}. Ban moi nay se tinh theo muc tieu hien tai.`;
  }
  return `Luu y: muc tieu dinh duong da doi ke tu khi thuc don dang ap dung duoc tao; ban moi nay se tinh theo muc tieu hien tai ${current}.`;
}

function parseCuisineCountryFromText(text: string): string | null {
  const s = normalizeAgentText(text);
  if (/\b(viet nam|mon viet|kieu viet|do an viet|am thuc viet|vietnamese)\b/.test(s)) return "VN";
  if (/\b(nhat ban|mon nhat|kieu nhat|japan|japanese|sushi)\b/.test(s)) return "JP";
  if (/\b(han quoc|mon han|kieu han|korea|korean|kimchi)\b/.test(s)) return "KR";
  if (/\b(thai lan|mon thai|kieu thai|thailand|thai)\b/.test(s)) return "TH";
  if (/\b(trung quoc|mon trung|kieu trung|china|chinese)\b/.test(s)) return "CN";
  if (/\b(mon my|kieu my|american|usa|us)\b/.test(s)) return "US";
  if (/\b(dia trung hai|mediterranean)\b/.test(s)) return "MEDITERRANEAN";
  if (/\b(mon y|kieu y|italy|italian)\b/.test(s)) return "IT";
  return null;
}

function parseVietnameseRegionFromText(text: string): "BAC" | "TRUNG" | "NAM" | null {
  const s = normalizeAgentText(text);
  if (/\b(mien bac|bac bo|bac ky|northern vietnam|north vietnam)\b/.test(s)) return "BAC";
  if (/\b(mien trung|trung bo|central vietnam)\b/.test(s)) return "TRUNG";
  if (/\b(mien nam|nam bo|nam ky|southern vietnam|south vietnam)\b/.test(s)) return "NAM";
  return null;
}

const VIETNAMESE_REGION_LABELS: Record<"BAC" | "TRUNG" | "NAM", string> = {
  BAC: "Miền Bắc",
  TRUNG: "Miền Trung",
  NAM: "Miền Nam",
};

function normalizeVietnameseRegion(value: unknown): "BAC" | "TRUNG" | "NAM" | null {
  return value === "BAC" || value === "TRUNG" || value === "NAM" ? value : null;
}

/**
 * M3: mục tiêu calo/macro KHÔNG BAO GIỜ do tầng chat này hay LLM chọn. Đó là NutritionGoal ACTIVE của người dùng khi có, không thì khuyến nghị ban đầu xác định mà onboarding tính (resolveNutritionTargetForUser của fitness-service).
 * Thiếu dữ liệu profile -> hỏi, không bao giờ rơi về mặc định chung 2200 kcal / 30-45-25 của processor.
 */
async function resolveNutritionTarget(identity: AgentIdentity): Promise<{ ok: true; target: NutritionTargetSnapshot } | { ok: false; message: string }> {
  try {
    const [targetResult, activeStateResult] = await Promise.allSettled([
      fitnessAgentDeps.tools.getNutritionTargetPreview(identity),
      typeof fitnessAgentDeps.tools.getNutritionActiveState === "function"
        ? fitnessAgentDeps.tools.getNutritionActiveState(identity)
        : Promise.resolve(null),
    ]);
    if (targetResult.status === "rejected") throw targetResult.reason;
    const t = targetResult.value;
    if (t.status === "insufficient_data") {
      const missing = t.missingFields.map((f) => MISSING_PROFILE_FIELD_VI[f] ?? f).join(", ");
      return { ok: false, message: `Mình chưa đủ dữ liệu hồ sơ để tính mục tiêu dinh dưỡng chuẩn cho bạn (còn thiếu: ${missing}). Hãy bổ sung trong hồ sơ rồi nhờ mình tạo lại — mình sẽ không dùng một mức calo chung chung thay cho mục tiêu thật của bạn.` };
    }
    const base = { calories: Math.round(t.calories), protein: Math.round(t.protein), carbs: Math.round(t.carbs), fat: Math.round(t.fat) };
    const planDrift = activeStateResult.status === "fulfilled" ? summarizeNutritionPlanDrift(activeStateResult.value) : undefined;
    return { ok: true, target: t.status === "ACTIVE_GOAL" ? { source: "ACTIVE_GOAL", goalId: t.goalId, ...base, planDrift } : { source: "COMPUTED", ...base, planDrift } };
  } catch {
    return { ok: false, message: "Mình chưa lấy được mục tiêu dinh dưỡng của bạn lúc này nên chưa tạo thực đơn — bạn thử lại sau ít phút nhé." };
  }
}

function targetNote(target: NutritionTargetSnapshot): string {
  const src = target.source === "ACTIVE_GOAL" ? "mục tiêu dinh dưỡng đang hoạt động của bạn" : "mục tiêu tính theo hồ sơ của bạn (công thức chuẩn của Gymini, chưa lưu thành mục tiêu)";
  const baseNote = `Calo/macro lấy từ ${src}: ${target.calories} kcal · P${target.protein}g C${target.carbs}g F${target.fat}g. AI chỉ chọn món trong các mức này.`;
  const drift = nutritionPlanDriftSentence(target);
  return drift ? `${baseNote} ${drift}` : baseNote;
}

function buildNutritionPlanPreviewBlock(actionId: string, risk: string, expiresAt: Date, content: any, draft: Pick<NutritionDraftPayload, "constraints" | "target">): AgentBlock {
  return {
    type: "NUTRITION_PLAN_PREVIEW", actionId, kind: "CREATE_NUTRITION_PLAN", risk,
    title: "Thực đơn do AI Coach tạo",
    goal: content.goal ?? null, mealsPerDay: content.mealsPerDay,
    dailyCaloriesTarget: content.dailyCaloriesTarget, proteinTargetGrams: content.proteinTargetGrams,
    carbTargetGrams: content.carbTargetGrams, fatTargetGrams: content.fatTargetGrams,
    targetNote: targetNote(draft.target),
    excludedFoods: draft.constraints.exclusions.map((e) => e.label),
    softPreferences: draft.constraints.hints,
    nutritionDays: (content.weeklySchedule ?? []).map((d: any) => ({
      dayNumber: d.dayNumber, title: d.title, totalCalories: d.totalCalories,
      meals: (d.meals ?? []).map((m: any) => ({
        mealType: m.mealType, title: m.title, calories: m.calories, protein: m.protein, carbs: m.carbs, fat: m.fat,
        items: (m.items ?? []).map((it: any) => ({ name: it.name, quantity: it.quantity, unit: it.unit, calories: it.calories })),
      })),
    })),
    expiresAt: expiresAt.toISOString(),
    note: "Bạn có thể yêu cầu chỉnh sửa trong đoạn chat (ví dụ \"Tôi không ăn cá\", \"Dị ứng đậu phộng\", \"Ít bữa hơn\"). Loại trừ thực phẩm được lọc chắc chắn; các mong muốn khác (ngân sách, món Việt, đổi bữa) chỉ là gợi ý cho AI. Mỗi lần chỉnh sẽ tính lại TOÀN BỘ thực đơn (có thể mất 1-2 phút, không sửa riêng một món). Xác nhận sẽ lưu thực đơn này vào hệ thống dinh dưỡng.",
  };
}

/**
 * Dựng/kiểm lại tham số queueNutritionPlanGeneration qua CÙNG zod schema mà route POST /plans/nutrition/generate thật dùng. Nếu một giá trị chỉ số cơ thể tuỳ chọn ngoài giới hạn của schema thì nó bị bỏ, nhưng mục tiêu có thẩm quyền và các loại trừ đã ép KHÔNG BAO GIỜ bị bỏ:
 * nếu chúng không qua validate thì nơi gọi không được sinh.
 */
function buildNutritionGenerationParams(
  goal: string, mealsPerDay: number, constraints: NutritionConstraintSet, target: NutritionTargetSnapshot, body: Record<string, unknown> = {},
): { ok: true; params: ReturnType<typeof GenerateNutritionPlanRequestSchema.parse> } | { ok: false } {
  const base = {
    goal, durationWeeks: 1, mealsPerDay,
    restrictions: constraintPromptLines(constraints),
    excludedFoodKeys: constraints.exclusions.map((e) => e.key),
    dailyCaloriesTarget: target.calories, proteinTargetG: target.protein, carbTargetG: target.carbs, fatTargetG: target.fat,
    cuisineCountry: typeof body.cuisineCountry === "string" ? body.cuisineCountry : undefined,
    vietnameseRegion: normalizeVietnameseRegion(body.vietnameseRegion) ?? undefined,
  };
  for (const extra of [body, {}]) {
    const parsed = GenerateNutritionPlanRequestSchema.safeParse({ ...base, ...extra });
    if (parsed.success) return { ok: true, params: parsed.data };
  }
  return { ok: false };
}

/** Claim EXECUTING cũ hơn mốc này được coi là request đã crash và có thể được nhận lại (reclaim). */
const EXECUTION_STALE_MS = 2 * 60_000;
type DraftDomain = "ROADMAP" | "WORKOUT" | "NUTRITION";
const DRAFT_KINDS = ["CREATE_PLAN_BUNDLE", "CREATE_WORKOUT_PLAN", "CREATE_NUTRITION_PLAN"] as const;
const DRAFT_DOMAIN_OF_KIND: Record<string, DraftDomain> = { CREATE_PLAN_BUNDLE: "ROADMAP", CREATE_WORKOUT_PLAN: "WORKOUT", CREATE_NUTRITION_PLAN: "NUTRITION" };
const DRAFT_DOMAIN_LABEL_VI: Record<DraftDomain, string> = { ROADMAP: "lộ trình", WORKOUT: "lịch tập", NUTRITION: "thực đơn" };
const AMBIGUOUS_REVISION_RE = /^(?:(?:doi|sua|chinh|thay)(?: lai)?(?: giup| di| nhe| nha)?(?: toi| minh)?|lam lai|lam khac di)[.!\s]*$/;
/** Strong, deterministic domain cues (accent-insensitive). A weak/generic
 * word alone (e.g. "20 phút") deliberately does NOT count. */
function classifyDraftDomains(text: string): DraftDomain[] {
  const s = normalizeAgentText(text);
  const out: DraftDomain[] = [];
  if (/\b(?:bua|thuc don|mon an|dinh duong|calo|ngan sach|di ung|khong an|kieng|nau an|thuc pham|mon viet|de mua|doi mon)\b/.test(s)) out.push("NUTRITION");
  if (/\b(?:bai tap|buoi tap|lich tap|squat|deadlift|bench|cable|ta don|thanh don|superset|hiep|phuong an khac|chu nhat|thu\s*[2-7]|t[2-7]|ngay (?:chan|nguc|lung|vai|tay|bung)|\d\s*buoi)\b/.test(s)) out.push("WORKOUT");
  if (/\b(?:lo trinh|giai doan|phase|roadmap)\b/.test(s)) out.push("ROADMAP");
  return out;
}

/**
 * Pipeline THẬT: truy xuất -> chấm điểm (scorePT/scoreTrainingProgramV2 không đổi) -> diễn giải (narrate) -> lưu một dòng fitnessRecommendation mới. Tách ra khỏi nhánh PT/PROGRAM của tryTurnUnguarded
 * (Phase 3 Batch 4, docs/ai-product/phase3-batch4-conversational-revision.md) để module revision mới (services/revision/pt-program-revision.ts) gọi ĐÚNG pipeline đó cho một lần tinh chỉnh loại-ứng-viên/ràng-buộc, thay vì cài đặt thứ hai.
 * Nơi gọi gốc (bên dưới) truyền excludeIds=[] mặc định: không đổi hành vi cho mọi nơi gọi hiện có.
 */
async function buildAndPersistRecommendation(
  identity: AgentIdentity, sessionId: string, effectiveKind: "PT" | "PROGRAM",
  preferences: AgentPreferences, context: { profile: any; coach: any }, excludeIds: string[] = [],
  origins?: PtSearchOrigins,
): Promise<{ answer: string; blocks: AgentBlock[] }> {
  const evidence = fitnessAgentDeps.tools.getScientificEvidence(preferences.goal!);
  const recommendationId = randomUUID();
  let block: AgentBlock;
  let historyAuditId: string | null = null;
  const excluded = new Set(excludeIds);
  let reference: PtSearchReference;
  let matchedBeforeExclusion = 0;
  if (effectiveKind === "PT") {
    const retrieval = await fitnessAgentDeps.tools.findPTCandidates(identity, preferences);
    historyAuditId = retrieval.historyAuditId;
    reference = retrieval.reference;
    matchedBeforeExclusion = retrieval.candidates.length;
    const ranked = retrieval.candidates
      .filter(pt => !excluded.has(pt.id))
      .map(pt => ({ pt, compatibility: scorePT(pt, preferences) }))
      .sort(comparePtRank)
      .slice(0, 5);
    // Recommendation Narrator (docs/ai-agent-system-target-architecture.md §3/§6): khả năng LLM mới DUY NHẤT trong luồng này. Không bao giờ xếp hạng lại hay chấm lại `ranked` ở trên; chỉ giải thích nó. Không bao giờ được làm hỏng chính
    // đề xuất: mọi lỗi (timeout, tắt, bị validate từ chối) hạ về các chuỗi why[] tĩnh ban đầu cho từng ứng viên, không bao giờ ném lỗi hay trả kết quả rỗng.
    // Khép vòng Image -> GoalContext -> Recommendation (khoảng trống mà docs/ai-agent-implementation-report.md tự nêu, đóng 2026-09-14): context.profile.goalIntent là đối tượng đã xác nhận dạng GoalIntentSchema từ luồng goal-image/text-goal
    // (fitness-goal-vision.service.ts -> POST /profile/agent/goal), vốn đã chảy qua getUserFitnessContext() bằng HTTP passthrough nhưng chưa từng được đọc. Chỉ trích các trường phân loại (extractGoalIntentGrounding), không bao giờ số, và
    // nó chỉ định hướng phần diễn giải, không bao giờ công thức xếp hạng của scorePT.
    const goalIntent = extractGoalIntentGrounding((context.profile as { goalIntent?: unknown }).goalIntent);
    const narrationResult = await fitnessAgentDeps.narrateRecommendations(
      ranked.map(r => ({ candidate: r.pt, compatibility: r.compatibility, history: r.pt.history })),
      evidence,
      { userId: identity.userId, goalIntent },
    ).catch(err => {
      logger.warn({ err: (err as Error)?.message, userId: identity.userId }, "[fitness-agent] recommendation narration failed; using static why[] fallback");
      return { narrations: [], usedFallback: true };
    });
    // Quan sát (docs/ai-agent-system-target-architecture.md §7): narrationUsed/narrationFallbackCount/historicalCohortsAvailable cho người đánh giá (hoặc bộ eval) phân biệt "narration đã chạy và qua validate" với "lặng lẽ rơi về template" mà không cần LLM thật
    // để tái hiện lần chạy: cùng kỷ luật log với các lời gọi logger.warn có cấu trúc khác trong file này.
    logger.info({
      userId: identity.userId, candidateCount: ranked.length,
      narratedCount: narrationResult.narrations.length,
      narrationFallbackCount: ranked.length - narrationResult.narrations.length,
      usedNarrationFallback: narrationResult.usedFallback,
      historicalCohortsAvailable: ranked.filter(r => r.pt.history.count > 0).length,
      evidenceCount: evidence.length,
    }, "[fitness-agent] PT recommendation narration summary");
    const narrationById = new Map(narrationResult.narrations.map(n => [n.candidateId, n]));
    const candidates = ranked.map(({ pt, compatibility }) => {
      const narration = narrationById.get(pt.id) ?? null;
      const history = localizeHistoryNote(pt.history);
      return {
        ...pt, compatibility,
        certificates: dedupeCertificates(pt.certificates),
        history,
        // summary thường chính là strengths[0] (câu "Mức phù hợp tổng thể…") → uniqueStrings để thẻ không hiện hai lần.
        why: uniqueStrings([partialDaysLabel(pt.dayCoverage), ...(narration ? [narration.summary, ...narration.strengths] : [
          "Chuyên môn phù hợp mục tiêu đã chọn", "Có lịch trống và gói trong giới hạn ngân sách",
          history.note,
        ])]),
        narration,
      };
    });
    block = { type: "PT_RECOMMENDATIONS", recommendationId, candidates, evidence,
      warnings: context.profile.reviewRequired ? ["Bạn đã báo cáo yếu tố sức khỏe cần chuyên gia xem xét."] : [],
      truncated: retrieval.truncated, usedNarrationFallback: narrationResult.usedFallback };
  } else {
    const retrieval = await fitnessAgentDeps.tools.findTrainingPrograms(identity, preferences);
    const goalIntent = extractGoalIntentGrounding((context.profile as { goalIntent?: unknown }).goalIntent);
    const ranked = retrieval.programs
      .filter(program => !excluded.has(program.id))
      .map(program => ({
        program,
        compatibility: scoreTrainingProgramV2(program, preferences, {
          userExperience: context.profile.experience,
          goalIntentFocusMuscles: goalIntent?.focusMuscles,
        }),
      }))
      .sort((a, b) => b.compatibility.total - a.compatibility.total || a.program.id.localeCompare(b.program.id))
      .slice(0, 5);
    const narrationResult = await fitnessAgentDeps.narrateProgramRecommendations(
      ranked.map(r => ({ program: r.program, compatibility: r.compatibility })),
      evidence,
      { userId: identity.userId },
    ).catch(err => {
      logger.warn({ err: (err as Error)?.message, userId: identity.userId }, "[fitness-agent] program narration failed; using static why[] fallback");
      return { narrations: [], usedFallback: true };
    });
    logger.info({
      userId: identity.userId, candidateCount: ranked.length,
      narratedCount: narrationResult.narrations.length,
      narrationFallbackCount: ranked.length - narrationResult.narrations.length,
      usedNarrationFallback: narrationResult.usedFallback,
      evidenceCount: evidence.length,
    }, "[fitness-agent] program recommendation narration summary");
    const narrationById = new Map(narrationResult.narrations.map(n => [n.candidateId, n]));
    const candidates = ranked.map(({ program, compatibility }) => {
      const narration = narrationById.get(program.id) ?? null;
      return {
        ...program,
        compatibility,
        why: uniqueStrings(narration ? [narration.summary, ...narration.strengths] : [
          "Mục tiêu, trình độ, thiết bị và số ngày phù hợp với dữ liệu hồ sơ hiện tại.",
          "Thời lượng ước tính nằm trong giới hạn bạn đã đưa ra.",
          "Chưa có cohort kết quả đủ tin cậy cho từng template chương trình; điểm này không phải dự đoán kết quả cá nhân.",
        ]),
        narration,
        // note rỗng: giao diện đã hiện "Chưa đủ bằng chứng lịch sử." khi count = 0; câu tiếng Anh cũ chỉ lặp ý.
        history: {
          count: 0,
          note: "",
          dataOrigin: program.dataOrigin,
        },
      };
    });
    block = { type: "PROGRAM_RECOMMENDATIONS", recommendationId, candidates, evidence, warnings: retrieval.warnings, usedNarrationFallback: narrationResult.usedFallback };
  }
  const candidates = block.candidates as Array<{ id: string }>;
  await prisma.fitnessRecommendation.create({ data: {
    id: recommendationId, userId: identity.userId, sessionId, type: effectiveKind,
    contextSnapshot: { preferences, experience: context.profile.experience, reviewRequired: context.profile.reviewRequired, historyAuditId,
      excludeIds: [...excluded],
      statedKeys: [...(origins?.stated ?? [])],
      trainingSummary: { ...context.coach.training_summary }, nutritionSummary: { ...context.coach.nutrition_summary } },
    candidateIds: candidates.map(c => c.id), scoringVersion: effectiveKind === "PT" ? FITNESS_SCORING.version : PROGRAM_SCORING_V2.version,
    similarityVersion: FITNESS_SCORING.similarityVersion, evidenceIds: evidence.map(e => e.id), historicalJourneyIds: [], result: block as any,
  } });
  const partialNote = partialDaysAnswerNote(block.candidates as Array<{ dayCoverage?: { matched: number; requested: number } }>);
  // Tìm PT: rỗng thì nói rõ điều kiện + nguồn + cách nới; có kết quả mà đang dùng giá trị trong hồ sơ thì nhắc một câu.
  if (effectiveKind === "PT" && origins && !candidates.length && !matchedBeforeExclusion) {
    const answer = await explainEmptyPtSearch(preferences, origins, reference,
      (relaxed) => fitnessAgentDeps.tools.findPTCandidates(identity, relaxed));
    return { answer, blocks: [block] };
  }
  const note = effectiveKind === "PT" && origins && candidates.length ? profileValuesNote(preferences, origins) : null;
  return { answer: candidates.length
    ? `${note ? `${note}

` : ""}Đây là các lựa chọn phù hợp từ dữ liệu Gymini.${partialNote ? ` ${partialNote}` : ""} Mức phù hợp là điểm phù hợp, không phải xác suất thành công. Mở từng thẻ để xem lý do và nguồn bằng chứng.`
    : "Chưa có lựa chọn phù hợp với đúng các điều kiện hiện tại. Bạn có thể nới ngân sách, đổi lịch hoặc hình thức tập rồi thử lại, hoặc xem toàn bộ huấn luyện viên tại mục **Huấn luyện viên** của ứng dụng để tự so sánh.", blocks: [block] };
}

export const fitnessAgent = {
  /**
   * Ranh giới lượt của agent. Người dùng chưa có dòng profile làm lần đọc profile lỗi với một 422 đúng dạng ("Complete your profile first"): đó là điều kiện ĐÃ BIẾT, phải thành hướng dẫn trong chat, không phải HTTP 500. Chỉ các điều kiện profile đã phân loại
   * được chuyển đổi (và chỉ thành text: không ghi, không tạo profile, không workflow); lỗi phân quyền và lỗi bất ngờ được ném lại để vẫn là lỗi thật.
   */
  async tryTurn(question: string, identity: AgentIdentity, sessionId: string, correlationId?: string): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    try {
      return await this.tryTurnUnguarded(question, identity, sessionId, correlationId);
    } catch (err) {
      const answer = profileFailureAnswer(err, { correlationId, userId: identity.userId, sessionId });
      if (answer === null) throw err;
      return { answer, blocks: [] };
    }
  },
  async tryTurnUnguarded(question: string, identity: AgentIdentity, sessionId: string, correlationId?: string): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    const intent = parseFitnessAgentIntent(question);
    // Điều phối workflow hội thoại AI Coach: kiểm TRƯỚC phần dispatch intent hiện có bên dưới (docs/conversational-ai-coach-workflow-design.md §Expected-slot priority): câu trả lời cho một câu hỏi slot đang chờ ("72 kg") thường không có
    // intent.kind nhận diện được của riêng nó, nên bước này PHẢI chạy trước nhánh `!intent.kind`, không phải sau. ownSession() được chuyển về đây (trước đây chỉ kiểm cho intent đã nhận diện) để lượt tiếp tục workflow không bao giờ bị xử lý với
    // một session id mà người gọi không thực sự sở hữu.
    await ownSession(identity, sessionId);
    // Confirmation-intent boundary (deterministic, before ANY intent-kind dispatch): a bare "Xác nhận cập nhật", "Ok lưu đi", "Tôi đồng ý",
    // "Đã lưu thành công chưa?" is answered from the real action state of this session — never by the model (which used to claim a save that
    // never happened) and never by an unrelated legacy classifier (the intent parser can match "lưu"/"xác nhận" into an unconnected kind,
    // e.g. a cycle handler, well before the null-intent dispatch). Phrases naming a specific artifact ("lưu lịch tập này", "lưu thực đơn
    // này") are deliberately NOT matched by the classifier — those keep their own existing, collision-aware redirect unshadowed.
    // Phase 3 Batch 2 (docs/ai-product/phase3-batch2-unified-turn.md) — diagnostic-only canonical
    // turn-understanding log. Observes whichever representation this turn actually produces;
    // never influences dispatch (fromConfirmationBoundary/logTurnUnderstanding are pure, and the
    // existing confirmationBoundary/g/intent-driven branches below are completely untouched).
    const confirmationIntentForDiagnostics = classifyConfirmationUtterance(question);
    if (confirmationIntentForDiagnostics) logTurnUnderstanding(correlationId, identity, sessionId, fromConfirmationBoundary(confirmationIntentForDiagnostics));
    const confirmationBoundary = await this.tryConfirmationBoundary(question, identity, sessionId, correlationId);
    if (confirmationBoundary) return confirmationBoundary;
    // The agent's own open yes/no question about the pending workout draft is answered BEFORE any other handler can read a bare
    // "đồng ý" / "không" in a different sense (recommendation review, intent parser…).
    if (parseBodyPartDecisionAnswer(normalizeAgentText(question))) {
      const open = await prisma.fitnessAgentAction.findFirst({
        where: { userId: identity.userId, sessionId, kind: "CREATE_WORKOUT_PLAN", status: "PENDING", expiresAt: { gt: new Date() } },
        orderBy: { createdAt: "desc" },
      });
      if (open && (open.payload as { pendingBodyPartDecision?: unknown } | null)?.pendingBodyPartDecision) {
        const answered = await this.tryReviseWorkoutPlanDraft(question, identity, sessionId, open);
        if (answered) return answered;
      }
    }
    // PT Copilot (Phase 4): "Client nào đang chậm tiến độ?" — a deterministic roster overview, answered before any model path. Only a
    // question that names a PT-side subject AND a progress concern gets here; an ordinary customer's message never does.
    if (isPtProposalRequest(question)) {
      const proposal = await this.proposePtClientActions(question, identity, sessionId);
      if (proposal) return proposal;
    }
    if (isPtRosterAdherenceQuestion(question)) {
      const overview = await this.tryPtRosterOverview(question, identity);
      if (overview) return overview;
    }
    // "Hướng A, 4 buổi, 60 phút" — the reply to the two-direction guide continues into the normal create-schedule flow.
    const directionChoice = parseDirectionChoice(question);
    if (directionChoice) {
      const continued = await this.tryTurn(questionForDirectionChoice(directionChoice), identity, sessionId);
      if (continued) return { ...continued, answer: `Mình dựa trên **hướng ${directionChoice.option}** nhé. ${continued.answer}` };
    }
    // "Tôi muốn giảm cân, bây giờ nên làm gì?" asks for a DIRECTION (two options + how to adapt), not for a generated schedule.
    const directionGoal = detectDirectionGoal(question);
    if (directionGoal) {
      let experienceLevel: string | null = null;
      try { experienceLevel = (await fitnessAgentDeps.tools.getUserFitnessContext(identity)).profile.experienceLevel ?? null; } catch { /* generic guide */ }
      return { answer: buildDirectionAnswer(directionGoal, { rawText: question, experienceLevel }), blocks: [] };
    }
    // Buổi tập ĐẦU TIÊN/kế tiếp THẬT của người dùng, "tập <bài> thế nào", và "tập ở nhà không có dụng cụ được không" được trả lời từ bản nháp / lịch / thư viện bài tập của họ, không bao giờ từ một buổi tập bịa ra.
    const guidance = await tryFirstSessionGuidance(question, identity, sessionId, fitnessAgentDeps.tools)
      ?? await tryHomeNoEquipmentAnswer(question, identity, fitnessAgentDeps.tools)
      ?? await tryExerciseHowTo(question, identity, fitnessAgentDeps.tools)
      ?? await tryDishAdditionAnalysis(question, identity, fitnessAgentDeps.tools);
    if (guidance) return guidance;
    // Người dùng hoàn toàn mới hỏi nên bắt đầu từ đâu nhận hướng dẫn khởi đầu (nhận biết profile, xác định), không phải bộ đọc "lịch hôm nay".
    if (isBeginnerStartQuestion(question)) {
      let profile: { goal?: string | null } | null = null;
      try { profile = (await fitnessAgentDeps.tools.getUserFitnessContext(identity)).profile as { goal?: string | null }; } catch { /* generic guide */ }
      return { answer: buildBeginnerStartAnswer(profile), blocks: [] };
    }
    // Khắc phục cuối M1: nutritionConstraints là tập TÍCH LUỸ, nhưng orchestrator (đã duyệt) không bao giờ ghi đè slot đã biết, nên một ràng buộc nêu ở lượt giữa sẽ mất. Gộp nó vào tập đã lưu của workflow đang hoạt động ở đây (tầng sản phẩm),
    // TRƯỚC khi xử lý slot chung, rồi phần đó tiếp tục không đổi.
    const accumulated = await this.accumulateNutritionWorkflowConstraints(question, identity, sessionId, intent.kind);
    if (accumulated) return accumulated;
    // "Vì sao PT thứ nhất phù hợp?" là câu hỏi VỀ đề xuất đã hiện, không phải tìm kiếm mới: nếu không có bước này nó khớp intent PT và khởi động lại workflow FIND_PT (hỏi lại ngày/ngân sách). Chỉ trả lời từ đề xuất đã lưu (chuỗi why xác định + điểm), không bao giờ bằng LLM.
    const explained = await this.tryExplainRecommendation(question, identity, sessionId);
    if (explained) return explained;
    // Phủ CI-V2 GLOBAL (flag CONVERSATIONAL_INTELLIGENCE_V2=on): hiểu lượt MUỐN gì trước mọi định tuyến workflow/RAG: các lần ĐỌC có thẩm quyền, đề xuất độc lập, ĐỀ XUẤT đổi mục tiêu, và các câu hỏi phụ không được phá một workflow đang chờ.
    let intentKindOverride: string | null = null;
    let loggedTurnUnderstanding = false;
    if (ciMode() === "on") {
      const g = await runGlobalTurn(question, identity, sessionId, intent.kind, {
        getUserFitnessContext: fitnessAgentDeps.tools.getUserFitnessContext, updateProfileFields: fitnessAgentDeps.tools.updateProfileFields,
      }, correlationId, isLikelyFoodSubstitutionMessage(question) || isLikelyMealLogMessage(question));
      if (g) {
        // "typed LLM fallback" là đúng chuỗi lý do mà kết quả được chấp nhận của llm-route.ts mang theo (global/llm-route.ts): dùng lại làm tín hiệu, không phải một lời gọi mới để tìm ra.
        logTurnUnderstanding(correlationId, identity, sessionId, fromGlobalRouteResult(g.route, { llmInvoked: g.route.reason === "typed LLM fallback" }));
        loggedTurnUnderstanding = true;
        // Phase 3 Batch 3 (docs/ai-product/phase3-batch3-multi-intent.md): đa ý định có giới hạn. Luôn lên kế hoạch + ghi log để quan sát (mặc định chế độ shadow); bộ thực thi chỉ CHẠY khi GYMINI_UNIFIED_AI_COACH="on", và chỉ ghi đè g.result cho đúng một khoảng
        // trống thật nó phủ (READ + RECOMMEND(PT/PROGRAM)): mọi tổ hợp khác không đổi, vẫn được trả lời hoàn toàn bởi bộ soạn MULTI hiện có ở trên.
        const boundedPlan = g.route.route === "MULTI" ? planBoundedTurn(g.route) : null;
        if (boundedPlan) {
          logBoundedTurnPlan(correlationId, identity, sessionId, boundedPlan);
          if (boundedPlan.handledBy === "BOUNDED_EXECUTOR" && unifiedCoachMode() === "on") {
            const executed = await executeBoundedTurn(boundedPlan, identity, question, sessionId, fitnessAgentDeps).catch((err) => {
              logger.warn({ err: (err as Error)?.message }, "[bounded-turn] executor failed; falling back to existing MULTI answer");
              return null;
            });
            if (executed) g.result = executed as { answer: string; blocks: AgentBlock[] };
          }
        }
      }
      if (g?.result) return g.result as { answer: string; blocks: AgentBlock[] };
      if (g?.skipAgent) return null;
      if (g?.overrideIntentKind) intentKindOverride = g.overrideIntentKind;
    }
    if (!loggedTurnUnderstanding) logTurnUnderstanding(correlationId, identity, sessionId, fromLegacyIntentKind(intent.kind));
    const workflowResult = await runWorkflowTurn(question, identity, sessionId, intentKindOverride ?? intent.kind, {
      getUserFitnessContext: fitnessAgentDeps.tools.getUserFitnessContext,
      updateProfileFields: fitnessAgentDeps.tools.updateProfileFields,
    });
    if (workflowResult && workflowResult.answer !== RESUME_SENTINEL) {
      return workflowResult as { answer: string; blocks: AgentBlock[] };
    }
    // workflowResult hoặc là null (không có workflow nào trong lượt này) hoặc là RESUME_SENTINEL (mọi slot bắt buộc vừa được biết/xác nhận). Khi resume thật, tin nhắn HIỆN TẠI (ví dụ "72 kg" trần hoặc "Xác nhận cập nhật") gần như không bao giờ mang
    // intent.kind nhận diện được của riêng nó: dispatch theo `intent.kind` ở đây sẽ lặng lẽ bỏ mất lần resume (lỗi thật bắt được lúc viết test E2E của chính module này: việc sinh roadmap/PT/program được resume không bao giờ chạy, lượt chỉ trả null).
    // Dispatch theo gatesIntentKind của chính workflow vừa hoàn tất mỗi khi đây là lần resume; còn lại hành xử y như trước.
    const isResuming = workflowResult?.answer === RESUME_SENTINEL;
    const effectiveKind = isResuming ? (workflowResult!.resumeIntentKind ?? null) : (intentKindOverride ?? intent.kind);
    if (effectiveKind === UPDATE_GOAL_INTENT_KIND) {
      const done = workflowResult?.resumeKnownSlots as { goal?: string; targetWeight?: number } | undefined;
      const goalTxt = done?.goal ? ` Mục tiêu: ${GOAL_LABEL[done.goal as Goal] ?? done.goal}${done.targetWeight ? `, cân nặng mục tiêu ${done.targetWeight}kg` : ""}.` : "";
      return { answer: `Đã cập nhật hồ sơ của bạn.${goalTxt}`, blocks: [{ type: "ACTION_RESULT", message: `Đã cập nhật hồ sơ của bạn.${goalTxt}` } as AgentBlock] };
    }
    if (!effectiveKind) {
      if (!isResuming) {
        // ROADMAP_REVISION (docs/conversational-ai-coach-workflow-design.md §Roadmap revision loop): tin nhắn tự do không có intent nhận diện nào khác, trong khi bản xem trước CREATE_PLAN_BUNDLE vẫn đang PENDING cho session này, được coi là yêu cầu sửa CHỈ bản NHÁP đó.
        // Kiểm đầu tiên (trước thay thế/ghi bữa ăn) vì nó dựa trên trạng thái thật phía server (một action đang chờ thật), không phải đoán từ khoá: tín hiệu mạnh nhất có sẵn. Không bao giờ chạy ở lượt resume: dispatch resume bên dưới đã sở hữu lượt này.
        // Định tuyến bản nháp đang chờ (roadmap bundle / workout / nutrition): khắc phục M4: routePendingDraftTurn chọn bản nháp nào sở hữu lượt này (dấu hiệu miền tường minh > bản nháp chạm gần nhất chưa bị thay thế > hỏi lại) thay vì thứ tự khớp-đầu-tiên cố định.
        const draftResult = await this.routePendingDraftTurn(question, identity, sessionId);
        if (draftResult) return draftResult;
        // Real Bug D follow-up: yêu cầu chỉ nêu ngày ("chỉ buổi 2") khi bản xem trước SUBSTITUTE_SAVED_EXERCISE đang chờ thì thu hẹp bản nháp đó. Cố ý để ngoài hệ DRAFT_KINDS/domain của routePendingDraftTurn: cơ chế đó tồn tại để phân xử giữa nhiều bản nháp
        // create-roadmap/workout/nutrition ĐỒNG THỜI, tình huống không áp dụng ở đây (bản nháp đổi một bài không bao giờ cạnh tranh với chúng), nên một kiểm tra riêng, hẹp hơn thì đơn giản và an toàn hơn là mở rộng hệ đó cho thêm một loại.
        const substituteRevision = await this.tryReviseSubstituteSavedExerciseDraft(question, identity, sessionId);
        if (substituteRevision) return substituteRevision;
        if (
          /\b(?:nang|tang|giam|rut|doi|chinh|them|muon)\b/.test(normalizeAgentText(question))
          && parseExercisesPerSessionRevision(normalizeAgentText(question)) !== null
        ) {
          return {
            answer: "Mình chưa thấy bản nháp lịch tập nào còn hiệu lực để chỉnh số bài mỗi buổi. Bạn hãy tạo lại lịch tập trước, rồi mình sẽ chỉnh trực tiếp trên bản nháp đó.",
            blocks: [],
          };
        }
        // Phase 3 Batch 4 (docs/ai-product/phase3-batch4-conversational-revision.md): sửa theo hội thoại đề xuất PT/PROGRAM mới nhất hoặc mục tiêu dinh dưỡng, và guard trung thực về đổi bài vĩnh viễn, cho các lượt tới đây mà không có intent nhận diện nào khác.
        // Có cổng flag (mặc định tắt): khi GYMINI_UNIFIED_AI_COACH off/shadow khối này không bao giờ chạy, lượt rơi xuống đúng hành vi trước Batch-4.
        // DEV 2026-12-12: a budget-only follow-up to real PT cards ("với ngân sách 2 triệu") must never reach the free-text model
        // (it invented PTs). Runs only when the flag-gated revision below is off — with the flag on, that block already covers it.
        if (unifiedCoachMode() !== "on") {
          const ptBudgetRevision = await tryRevisePtBudgetFollowUp(question, identity, sessionId, {
            getUserFitnessContext: fitnessAgentDeps.tools.getUserFitnessContext, build: buildAndPersistRecommendation,
          });
          if (ptBudgetRevision) return ptBudgetRevision;
        }
        if (unifiedCoachMode() === "on") {
          const recommendationRevision = await tryReviseRecommendation(question, identity, sessionId, {
            getUserFitnessContext: fitnessAgentDeps.tools.getUserFitnessContext, build: buildAndPersistRecommendation,
          }).catch((err) => { logger.warn({ err: (err as Error)?.message }, "[revision] PT/PROGRAM revision failed"); return null; });
          if (recommendationRevision) return recommendationRevision;
          const nutritionRevision = await tryReviseNutritionTarget(question, identity, { resolveNutritionTarget })
            .catch((err) => { logger.warn({ err: (err as Error)?.message }, "[revision] nutrition revision failed"); return null; });
          if (nutritionRevision) return nutritionRevision;
        }
        // Lỗi thật 2026-10-23, tìm thấy trực tiếp: yêu cầu đổi bài của lịch đã lưu ("ngày mai tôi tập gì" -> câu trả lời xác định thật, rồi "thay bài X bằng bài Y") không có intent nhận diện ở đây và rơi tới tận chat LLM chung, vốn bịa ra một bảng tuần hoàn toàn mới (không phải
        // các bài đã lưu thật của người dùng) và trình bày như đã áp dụng: không có gì được lưu, và hầu hết bài hiển thị cũng không phải thay thế thật của dữ liệu thật. Guard này đã có sẵn và được test đầy đủ (revision-workout-guards.test.ts) nhưng chỉ tới được sau unifiedCoachMode()="on"
        // ở trên, đi kèm hai tính năng revision không liên quan, phạm vi riêng (PT/PROGRAM và mục tiêu dinh dưỡng) mà bản sửa này không đụng. Được kéo ra chạy vô điều kiện: nó chỉ trả một thông báo trung thực "chưa thể đổi vĩnh viễn việc này qua chat" hoặc null (không bao giờ bịa dữ liệu),
        // nên an toàn bất kể trạng thái flag đó, và đóng thẳng ảo giác mà task này được giao sửa.
        // Real Bug D fix (2026-10-23): trước khi rơi xuống lời từ chối trung thực "chưa làm được" bên dưới, thực sự thử việc thay thế thật trên lịch đã lưu. Trả null (không phải lời từ chối) chỉ khi tin nhắn không parse được như một yêu cầu đổi có đích danh ("thay X bằng Y"):
        // mọi trường hợp NÓ parse được đều được trả lời ở đây, trung thực, dù là bản xem trước thật, câu hỏi khớp mơ hồ hay thông báo không tìm thấy, nên văn bản từ chối cũ không bao giờ hiện cho một yêu cầu mà nay nó thực sự hiểu.
        const substituteProposal = await this.trySubstituteSavedExercise(question, identity, sessionId);
        if (substituteProposal) return substituteProposal;
        const hasPendingWorkoutDraft = await prisma.fitnessAgentAction.findFirst({
          where: { userId: identity.userId, sessionId, kind: "CREATE_WORKOUT_PLAN", status: "PENDING", expiresAt: { gt: new Date() } },
        }) !== null;
        // Domain boundary (V1 RC1): extractExerciseRevisionKeyword returns a "keyword" for ANY đổi/thay message, so a FOOD swap
        // ("tôi muốn đổi món ăn") got the permanent-EXERCISE-swap refusal. Food-domain turns skip the exercise guard entirely and
        // reach the food-substitution path below; the guard itself (b4) is unchanged.
        const permanentSwapGuard = isFoodDomainSwap(question) ? null : tryExplainUnsupportedPermanentSwap(question, hasPendingWorkoutDraft, extractExerciseRevisionKeyword);
        if (permanentSwapGuard) return permanentSwapGuard;
        // Same honest answer for "thêm/tăng thêm 1 bài" on the saved schedule (no add endpoint exists): never let generic chat
        // present an invented "lịch tập mới" as applied (live DEV finding 2026-12-12, see workout-guards.ts).
        const permanentAddGuard = tryExplainUnsupportedPermanentAdd(question, hasPendingWorkoutDraft);
        if (permanentAddGuard) return permanentAddGuard;
        // Không phải PT/PROGRAM/SELECT: kiểm yêu cầu thay thế thực phẩm trước khi rơi xuống pipeline chat RAG/LLM thường (xem docs/agentic-fitness/01_NUTRITION_AGENT_TOOLS_PLAN.md). Cổng từ khoá rẻ trước để không thêm lời gọi LLM cho mọi tin nhắn chat không liên quan.
        if (isLikelyFoodSubstitutionMessage(question)) {
          const substitutionResult = await this.trySubstitution(question, identity, sessionId);
          if (substitutionResult) return substitutionResult;
        }
        if (isLikelyMealLogMessage(question)) {
          const mealLogResult = await this.tryMealLog(question, identity, sessionId);
          if (mealLogResult) return mealLogResult;
        }
      }
      return null;
    }
    if (effectiveKind === "EVALUATE") return this.tryEvaluateCycle(identity);
    if (effectiveKind === "CREATE_PLAN_BUNDLE") return this.proposePlanBundle(identity, sessionId, question);
    if (effectiveKind === "SAVE_GENERATED_PLAN") return this.proposeSaveGeneratedPlan(identity, sessionId);
    if (effectiveKind === "CREATE_WORKOUT_PLAN") return this.proposeWorkoutPlan(identity, sessionId, workflowResult?.resumeKnownSlots);
    if (effectiveKind === "CREATE_NUTRITION_PLAN") return this.proposeNutritionPlan(question, identity, sessionId, workflowResult?.resumeKnownSlots);
    if (effectiveKind === "ROADMAP_STATUS") return this.answerRoadmapStatus(identity);
    if (effectiveKind === "ROADMAP_ADVANCE") return this.proposeRoadmapAdvance(identity, sessionId);
    if (effectiveKind === "ROADMAP_REBUILD") return this.proposeRoadmapRebuild(identity, sessionId);
    if (effectiveKind === "ROADMAP_ARCHIVE") return this.proposeRoadmapArchive(identity, sessionId);
    if (effectiveKind === "CYCLE_COMPLETE") return this.proposeCycleComplete(identity, sessionId);
    if (effectiveKind === "CYCLE_CANCEL") return this.proposeCycleCancel(identity, sessionId);
    if (effectiveKind === "SEND_PLAN_TO_PT_REVIEW") return this.proposePlanReviewSubmit(identity, sessionId);
    if (effectiveKind === "WORKOUT_START") return this.proposeWorkoutSession(identity, sessionId, "WORKOUT_START");
    if (effectiveKind === "WORKOUT_SKIP") return this.proposeWorkoutSession(identity, sessionId, "WORKOUT_SKIP");
    if (effectiveKind === "WORKOUT_CANCEL") return this.proposeWorkoutSession(identity, sessionId, "WORKOUT_CANCEL");
    if (effectiveKind === "REVIEW") return this.tryReviewRecommendation(intent.reviewDecision!, intent.reviewTarget, identity, sessionId);
    if (effectiveKind === "SELECT") {
      const recommendation = await prisma.fitnessRecommendation.findFirst({ where: { userId: identity.userId, sessionId }, orderBy: { createdAt: "desc" } });
      if (!recommendation) return { answer: "Hãy tìm PT hoặc chương trình phù hợp trước khi chọn.", blocks: [] };
      if (!intent.candidateNumber && recommendation.candidateIds.length !== 1) return { answer: "Bạn muốn chọn mục nào? Hãy dùng nút Chọn hoặc nói số thứ tự để tránh chọn nhầm.", blocks: [recommendation.result as AgentBlock] };
      const candidateId = recommendation.candidateIds[(intent.candidateNumber ?? 1) - 1];
      if (!candidateId) return { answer: "Số thứ tự không có trong danh sách hiện tại.", blocks: [recommendation.result as AgentBlock] };
      const block = await this.prepare(identity, recommendation.id, candidateId);
      return { answer: "Hãy kiểm tra thông tin bên dưới và xác nhận trước khi thay đổi kế hoạch hoặc đăng ký PT.", blocks: [block] };
    }
    const context = await fitnessAgentDeps.tools.getUserFitnessContext(identity);
    const previous = await prisma.fitnessRecommendation.findFirst({ where: { userId: identity.userId, sessionId }, orderBy: { createdAt: "desc" } });
    const previousPreferences = previous ? (previous.contextSnapshot as any)?.preferences : {};
    // resumeKnownSlots (chỉ có khi workflow resume: xem orchestrator.ts) mang các slot WORKFLOW_ONLY goal/days/sessionMinutes/budgetVnd của FIND_PT/FIND_TRAINING_PROGRAM, vừa được resolve qua chat lượt này nhưng cố ý không bao giờ ghi vào UserProfile:
    // nếu thiếu thì lần tìm PT/PROGRAM được resume sẽ suy lại sở thích chỉ từ profile (không đổi) và hỏi lại ngay điều người dùng vừa trả lời.
    // Codex Evaluation #1 §16/§40 (mở rộng bởi docs/conversational-ai-coach-remediation-2.md §7): resumeKnownSlots.budgetVnd có thể là sentinel "NO_CAP" của chính workflow (find-pt-program.workflow.ts), không bao giờ là giá trị AgentPreferences.budgetVnd thật.
    // Được phát hiện và bỏ thành `undefined` TRƯỚC lần parse zod bên dưới: AgentPreferencesSchema.budgetVnd là schema số dương chặt và sẽ ném lỗi với chuỗi thô. `noBudgetCap` được theo dõi riêng để phép kiểm tra bắt buộc ngay sau coi câu trả lời "không giới hạn" tường minh là đã thoả, không phải "còn thiếu" (như budgetVnd falsy trần vẫn nghĩa).
    const resumeBudget = (workflowResult?.resumeKnownSlots as { budgetVnd?: unknown } | undefined)?.budgetVnd;
    const noBudgetCap = resumeBudget === "NO_CAP";
    // `experienceLevel` (FIND_TRAINING_PROGRAM, GAP-17) là PROFILE_FACT: lúc workflow resume nó đã được ghi vào profile thật, nơi fitness-service đọc. Nó không phải trường AgentPreferences (schema chặt): bỏ ra.
    const { experienceLevel: _profileFactOnly, ...resumeSlots } = (workflowResult?.resumeKnownSlots ?? {}) as Record<string, unknown>;
    const resumeKnownSlotsForPreferences = noBudgetCap
      ? { ...resumeSlots, budgetVnd: resolveBudgetPreference(resumeBudget as never) }
      : resumeSlots;
    // Tìm PT: điều kiện nêu trong CHÍNH tin nhắn này được hiểu tốt hơn regex (LLM trích có kiểm quote, tự rơi về regex khi lỗi: services/pt-search-extract.ts; kết quả được cache theo tin nhắn nên không gọi lại LLM sau lần của workflow).
    // Mỗi trường: giá trị đã qua kiểm thắng regex của intent ("500k-1tr" -> 1 triệu thay vì 500k). Giá trị nêu trong tin nhắn vẫn thắng hồ sơ như trước.
    let statedNow: Partial<AgentPreferences> = intent.preferences;
    if (effectiveKind === "PT") {
      const extraction = await extractPtSearchSlots(question, identity.userId);
      // Đoạn "ra lệnh" (SYSTEM:, ignore instructions…) không được đóng góp điều kiện nào, kể cả qua regex của intent (chỉ việc trích điều kiện; câu hỏi vẫn nguyên).
      const stripped = stripDirectiveSegment(question);
      const baseStated = stripped === question ? intent.preferences : parseConstraintPhrase(stripped);
      statedNow = { ...baseStated, ...Object.fromEntries(Object.entries(extraction.slots).filter(([, v]) => v !== undefined)) };
      if (extraction.budgetVetoed) { delete statedNow.budgetVnd; delete statedNow.budgetUnit; } // "trên 2 triệu" là mức sàn, không phải trần: regex đã đọc nhầm thành trần 2 triệu
    }
    const preferencesInput: Record<string, unknown> = {
      goal: context.profile.goal ?? undefined, days: context.profile.days.length ? context.profile.days : undefined,
      sessionMinutes: context.profile.sessionMinutes, // KHÔNG đọc ngân sách từ hồ sơ: chỉ lời người dùng (tin nhắn này / workflow vừa resume / đề xuất trước trong cùng cuộc trò chuyện) mới là ngân sách
      ...previousPreferences, ...resumeKnownSlotsForPreferences, ...statedNow,
    };
    if (effectiveKind === "PT") {
      // Đơn vị đi theo số tiền ĐƯỢC NÊU lượt này (hoặc trong workflow vừa resume), không bao giờ theo số tiền cũ: số tiền mới mà không có đơn vị đi kèm thì xác định lại theo ngưỡng. Ngân sách từ hồ sơ/đề xuất trước giữ đơn vị đi kèm nó (hồ sơ: mặc định cả gói).
      const budgetNow = statedNow.budgetVnd ?? (resumeKnownSlotsForPreferences as { budgetVnd?: number }).budgetVnd;
      if (typeof budgetNow === "number") {
        preferencesInput.budgetUnit = statedNow.budgetUnit ?? (statedNow.budgetVnd === undefined ? (resumeSlots as { budgetUnit?: PtBudgetUnit }).budgetUnit : undefined) ?? resolveBudgetUnit(budgetNow);
      }
      // Cả gói là mặc định của user-service: chỉ gửi đơn vị khi nó đổi cách lọc (SESSION), và không bao giờ gửi đơn vị mồ côi khi không có ngân sách.
      if (preferencesInput.budgetUnit === "PACKAGE" || preferencesInput.budgetVnd === undefined) delete preferencesInput.budgetUnit;
    }
    const preferences = AgentPreferencesSchema.parse(preferencesInput);
    const previouslyStated = (previous?.contextSnapshot as { statedKeys?: string[] } | undefined)?.statedKeys ?? [];
    const origins: PtSearchOrigins = {
      stated: new Set([...Object.keys(resumeSlots), ...Object.keys(statedNow), ...previouslyStated]),
      profile: context.profile, noBudgetCap,
    };
    if (!preferences.goal || !preferences.days?.length || (effectiveKind === "PT" && !preferences.budgetVnd && !noBudgetCap)) {
      return { answer: "Để tìm lựa chọn phù hợp, hãy cho biết mục tiêu, các ngày bạn tập được (ví dụ T2-T4-T6), thời lượng mỗi buổi và ngân sách nếu cần PT.", blocks: [] };
    }
    // Phase 3 Batch 4: loại trừ chỉ được mang tiếp từ đề xuất CÙNG loại (loại trừ PT không bao giờ được rò vào bộ lọc ứng viên của tìm PROGRAM, và ngược lại).
    const carriedExcludeIds = previous && previous.type === effectiveKind ? ((previous.contextSnapshot as any)?.excludeIds ?? []) : [];
    return buildAndPersistRecommendation(identity, sessionId, effectiveKind as "PT" | "PROGRAM", preferences, context, carriedExcludeIds, origins);
  },
  async prepare(identity: AgentIdentity, recommendationId: string, candidateId: string, packageId?: string): Promise<AgentBlock> {
    const rec = await prisma.fitnessRecommendation.findFirst({ where: { id: recommendationId, userId: identity.userId } });
    if (!rec || !rec.candidateIds.includes(candidateId)) throw fail("Recommendation not found", 404);
    await ownSession(identity, rec.sessionId);
    if (Date.now() - rec.createdAt.getTime() > 30 * 60000) throw fail("Recommendation expired. Search again.", 409);
    const candidates = (rec.result as any).candidates as any[];
    const candidate = candidates.find(c => c.id === candidateId);
    const preferences = (rec.contextSnapshot as any).preferences as AgentPreferences;
    const kind: AgentActionKind = rec.type === "PT" ? "CREATE_PT_CONTRACT_DRAFT" : "APPLY_TRAINING_PLAN";
    const selectedPackage = rec.type === "PT" ? candidate.packages.find((p: any) => packageId ? p.id === packageId : p.id === candidate.packages[0]?.id) : null;
    if (rec.type === "PT" && !selectedPackage) throw fail("Package not found", 404);
    const action = await prisma.fitnessAgentAction.create({ data: {
      userId: identity.userId, sessionId: rec.sessionId, recommendationId: rec.id, kind, risk: agentActionRisk(kind),
      payload: rec.type === "PT" ? { ptId: candidateId, packageId: selectedPackage.id, preferences }
        : { templateId: candidateId, fingerprint: candidate.fingerprint, preferences, startDate: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date()) },
      expiresAt: new Date(Date.now() + 15 * 60000),
    } });
    await prisma.fitnessRecommendation.update({ where: { id: rec.id }, data: { selectedCandidateId: candidateId } });
    return { type: "ACTION_CONFIRMATION", actionId: action.id, kind, risk: action.risk,
      title: candidate.name, summary: selectedPackage ?? { days: candidate.daysPerWeek, durationWeeks: candidate.durationWeeks, replacesCurrentPlan: true },
      expiresAt: action.expiresAt.toISOString(), note: rec.type === "PT" ? "Tạo bản nháp; chưa thanh toán. PT vẫn phải duyệt yêu cầu qua quy trình hợp đồng hiện có." : "Áp dụng sẽ thay thế lịch chưa hoàn thành và liên kết chương trình với chu kỳ tập." };
  },
  async execute(identity: AgentIdentity, actionId: string, confirmed: boolean): Promise<AgentBlock> {
    if (confirmed !== true) throw fail("Explicit confirmation required");
    const action = await prisma.fitnessAgentAction.findFirst({ where: { id: actionId, userId: identity.userId } });
    if (!action) throw fail("Action not found", 404);
    await ownSession(identity, action.sessionId);
    if (action.status === "COMPLETED") return action.result as AgentBlock;
    // Bất biến trạng thái kết thúc (M3): chỉ action PENDING mới được thực thi. CANCELLED là kết thúc: thẻ cũ / tab thứ hai / phát lại không bao giờ làm nó sống lại. Kiểm ở lối vào chung TRƯỚC mọi lời gọi nghiệp vụ.
    if (action.status === "CANCELLED") throw fail("Action is CANCELLED and can no longer be confirmed.", 409);
    if (action.status !== "PENDING" && action.status !== "EXECUTING") throw fail(`Action is ${action.status} and can no longer be confirmed.`, 409);
    if (action.expiresAt < new Date() && action.status === "PENDING") throw fail("Action expired. Refresh the recommendation.", 409);

    // Chốt chặn race lúc hoàn tất: xác nhận và bỏ qua cạnh tranh trên MỘT chuyển trạng thái DB nguyên tử, PENDING -> EXECUTING (xác nhận) / PENDING -> CANCELLED (bỏ qua), mỗi cái là một UPDATE có điều kiện. Đúng một bên thắng; bên thua đọc lại và trả lời trung thực.
    // Chạy được giữa nhiều tiến trình (trọng tài là dòng DB, không phải bộ nhớ) và không giữ transaction DB suốt lời gọi HTTP nghiệp vụ: claim ngắn, gọi bên ngoài, hoàn tất ngắn.
    let claimed = false;
    if (action.status === "PENDING") {
      claimed = (await prisma.fitnessAgentAction.updateMany({
        where: { id: action.id, userId: identity.userId, status: "PENDING" },
        data: { status: "EXECUTING", result: { executingSince: new Date().toISOString() } },
      })).count === 1;
    } else {
      // EXECUTING: request khác đang sở hữu. Chỉ claim CŨ (tiến trình crash) mới được nhận lại; tính idempotent theo sourcePlanId ở phía hạ nguồn làm việc thử lại an toàn. Bản thân việc nhận lại là một update có điều kiện trên đúng marker cũ vừa đọc, nên hai bên reclaim không thể cùng thắng.
      const since = Date.parse((action.result as any)?.executingSince ?? "");
      if (Number.isFinite(since) && Date.now() - since > EXECUTION_STALE_MS) {
        claimed = (await prisma.fitnessAgentAction.updateMany({
          where: { id: action.id, userId: identity.userId, status: "EXECUTING", result: { equals: action.result as any } },
          data: { result: { executingSince: new Date().toISOString() } },
        })).count === 1;
      }
    }
    if (!claimed) {
      const latest = await prisma.fitnessAgentAction.findFirst({ where: { id: action.id, userId: identity.userId }, select: { status: true, result: true } });
      if (latest?.status === "COMPLETED") return latest.result as AgentBlock; // the winner already finished: idempotent
      if (latest?.status === "EXECUTING") throw fail("Action is already being executed — please wait a moment.", 409);
      throw fail(`Action is ${latest?.status ?? "unavailable"} and can no longer be confirmed.`, 409);
    }
    const release = () => prisma.fitnessAgentAction.updateMany({ where: { id: action.id, userId: identity.userId, status: "EXECUTING" }, data: { status: "PENDING", result: null as any } });
    let outcome: { block: AgentBlock; retryable: boolean };
    try {
      outcome = await this.runActionBranch(identity, action);
    } catch (err) {
      await release(); // nothing was committed by the business layer -> retryable, never stuck EXECUTING
      throw err;
    }
    if (outcome.retryable) {
      // Lần ghi nghiệp vụ THẤT BẠI sau khi ta đã claim. Không ghi một COMPLETED giả: trả action về PENDING để người dùng thử lại (hoặc bỏ qua) và trạng thái lưu khớp với kết quả thật.
      await release();
      return outcome.block;
    }
    await prisma.fitnessAgentAction.updateMany({ where: { id: action.id, status: "EXECUTING" }, data: { status: "COMPLETED", result: outcome.block as any } });
    return outcome.block;
  },
  /**
   * Các nhánh nghiệp vụ theo từng loại action, chỉ chạy SAU KHI người gọi đã giữ claim EXECUTING nguyên tử (xem execute()). `retryable` = lần ghi nghiệp vụ thất bại và claim phải được trả lại.
   */
  async runActionBranch(identity: AgentIdentity, action: { id: string; kind: string; sessionId: string; recommendationId: string | null; payload: unknown }): Promise<{ block: AgentBlock; retryable: boolean }> {
    const payload = action.payload as any;
    let block: AgentBlock;
    let retryable = false;
    if (action.kind === "CREATE_PT_CONTRACT_DRAFT") {
      const draft = await fitnessAgentDeps.tools.createPTContractDraft(identity, { ...payload, actionId: action.id });
      // Một action ID thứ hai ổn định cho phép khôi phục sau khi phía trên đã thành công nhưng mất response.
      const confirmation = await prisma.fitnessAgentAction.upsert({ where: { id: draft.id }, update: {}, create: {
        id: draft.id, userId: identity.userId, sessionId: action.sessionId, recommendationId: action.recommendationId,
        kind: "CONFIRM_PT_CONTRACT", risk: "HIGH", payload: { draftId: draft.id }, expiresAt: new Date(draft.expiresAt),
      } });
      block = { type: "ACTION_CONFIRMATION", actionId: confirmation.id, kind: confirmation.kind, risk: "HIGH", title: "Xác nhận yêu cầu hợp đồng PT",
        summary: draft.snapshot, expiresAt: draft.expiresAt, note: "Chỉ gửi yêu cầu hợp đồng. PT duyệt và bạn thanh toán qua quy trình hiện có; chưa tự động trừ tiền." };
    } else if (action.kind === "CONFIRM_PT_CONTRACT") {
      block = { type: "ACTION_RESULT", ...await fitnessAgentDeps.tools.confirmPTContract(identity, payload.draftId) };
    } else if (action.kind === "APPLY_TRAINING_PLAN") {
      block = { type: "ACTION_RESULT", ...await fitnessAgentDeps.tools.applyTrainingPlan(identity, { ...payload, actionId: action.id, confirmed: true }) };
    } else if (
      action.kind === "ACCEPT_TRAINING_RECOMMENDATION" || action.kind === "REJECT_TRAINING_RECOMMENDATION" ||
      action.kind === "ACCEPT_NUTRITION_RECOMMENDATION" || action.kind === "REJECT_NUTRITION_RECOMMENDATION"
    ) {
      await fitnessAgentDeps.tools.reviewRecommendation(identity, payload);
      const isNutrition = action.kind.includes("NUTRITION");
      const isAccept = action.kind.startsWith("ACCEPT");
      block = { type: "ACTION_RESULT", message: `Đã ${isAccept ? "chấp nhận" : "từ chối"} đề xuất ${isNutrition ? "dinh dưỡng" : "tập luyện"}.`, nextUrl: "/client/training" };
    } else if (action.kind === "CREATE_PLAN_BUNDLE") {
      // Ba lần ghi thật, độc lập, tuần tự. Tiến độ từng bước được lưu trên action (`bundleProgress`) khi nó xảy ra, nên xác nhận lại sau một lỗi MỘT PHẦN chỉ chạy các bước chưa xong: roadmap đã được chấp nhận không bao giờ bị chấp nhận hai lần (acceptRoadmapDraft không idempotent),
      // chương trình workout đã áp và mục tiêu dinh dưỡng đã tạo không bao giờ lặp lại. Không bao giờ khẳng định thành công đầy đủ khi lỗi một phần: mỗi bước được báo đúng điều thực sự đã xảy ra.
      const draft = payload.roadmapDraft as any;
      type BundleProgress = { roadmapId?: string; roadmapActive?: boolean; workoutDone?: boolean; nutritionDone?: boolean; legacyCycleClosed?: boolean };
      const progress: BundleProgress = { ...(payload.bundleProgress ?? {}) };
      const persistProgress = async (extend = false) => {
        await prisma.fitnessAgentAction.update({
          where: { id: action.id },
          data: { payload: { ...payload, bundleProgress: progress } as any, ...(extend ? { expiresAt: new Date(Date.now() + 15 * 60000) } : {}) },
        });
      };
      // `permanent`: thử lại không đổi được kết quả (ví dụ không có chương trình khớp) -> không được giữ action mở.
      const steps: { step: string; ok: boolean; detail?: string; permanent?: boolean }[] = [];
      if (progress.roadmapActive) {
        steps.push({ step: "roadmap", ok: true, detail: "đã tạo từ lần trước" });
      } else {
        try {
          // Chỉ cycle mà thẻ đã nêu (payload.legacyCycle), không bao giờ cái tình cờ đang active lúc xác nhận.
          if (payload.legacyCycle?.id && !progress.legacyCycleClosed) {
            try {
              await fitnessAgentDeps.tools.completeCycle(identity, payload.legacyCycle.id);
            } catch (err: any) {
              if (!(err?.status === 409 && /already completed/i.test(String(err?.message)))) throw err;
            }
            progress.legacyCycleClosed = true;
            await persistProgress();
          }
          if (!progress.roadmapId) {
            const accepted = await fitnessAgentDeps.tools.acceptRoadmapDraft(identity, {
              name: "Lộ trình do AI Coach tạo", goalType: draft.goalType, plannedStartAt: draft.plannedStartAt,
              phases: draft.phases,
              configuration: { aiDraft: { summary: draft.summary, reasoningSummary: draft.reasoningSummary, confidence: draft.confidence, warnings: draft.warnings, assumptions: draft.assumptions } },
            });
            progress.roadmapId = (accepted as any).roadmap.id;
            await persistProgress();
          }
          await fitnessAgentDeps.tools.activateRoadmap(identity, progress.roadmapId!);
          progress.roadmapActive = true;
          await persistProgress();
          steps.push({ step: "roadmap", ok: true });
        } catch (err: any) {
          steps.push({ step: "roadmap", ok: false, detail: err?.message ?? "Không tạo được lộ trình" });
        }
      }
      if (progress.workoutDone) {
        steps.push({ step: "workout", ok: true, detail: "đã tạo từ lần trước" });
      } else if (payload.workoutCandidate) {
        try {
          await fitnessAgentDeps.tools.applyTrainingPlan(identity, {
            templateId: payload.workoutCandidate.id, fingerprint: payload.workoutCandidate.fingerprint,
            preferences: payload.preferences,
            startDate: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date()),
            actionId: action.id, confirmed: true,
          });
          progress.workoutDone = true;
          await persistProgress();
          steps.push({ step: "workout", ok: true });
        } catch (err: any) {
          steps.push({ step: "workout", ok: false, detail: err?.message ?? "Không tạo được chương trình tập" });
        }
      } else {
        steps.push({ step: "workout", ok: false, permanent: true, detail: "Không có chương trình tập phù hợp để áp dụng" });
      }
      if (progress.nutritionDone) {
        steps.push({ step: "nutrition", ok: true, detail: "đã tạo từ lần trước" });
      } else {
        try {
          const nutritionResult = await fitnessAgentDeps.tools.bootstrapNutrition(identity);
          const nutritionOutcome = (nutritionResult as any).data;
          if (nutritionOutcome?.status === "insufficient_data") {
            // bootstrapNutrition KHÔNG ghi NutritionGoal nào (ví dụ thiếu activityLevel): không bao giờ trình bày đó là thành công.
            // tên trường bằng tiếng Việt thường (thẻ từng hiện "(activityLevel)")
            const missing = Array.isArray(nutritionOutcome.missingFields) ? nutritionOutcome.missingFields.map((f: string) => PROFILE_FIELD_LABEL_VI[f] ?? f).join(", ") : "";
            steps.push({ step: "nutrition", ok: false, detail: `Chưa tạo được mục tiêu dinh dưỡng vì thiếu dữ liệu hồ sơ${missing ? ` (${missing})` : ""}. Bổ sung rồi tạo lại.` });
          } else {
            progress.nutritionDone = true;
            await persistProgress();
            steps.push({ step: "nutrition", ok: true, detail: nutritionOutcome?.status });
          }
        } catch (err: any) {
          steps.push({ step: "nutrition", ok: false, detail: err?.message ?? "Không tạo được mục tiêu dinh dưỡng" });
        }
      }
      const allOk = steps.every(s => s.ok);
      // Có thứ lỗi mà thử lại sửa được: trả action về (PENDING, giữ tiến độ, gia hạn cửa sổ) thay vì ghi COMPLETED làm kẹt các phần còn thiếu. Chỉ lỗi vĩnh viễn thì không giữ action mở.
      const canRetry = steps.some(s => !s.ok && !s.permanent);
      if (canRetry) {
        retryable = true;
        await persistProgress(true);
      }
      const label: Record<string, string> = { roadmap: "Lộ trình", workout: "Chương trình tập", nutrition: "Mục tiêu dinh dưỡng" };
      const summaryLines = steps.map(s => `${s.ok ? "✅" : "❌"} ${label[s.step]}${s.detail ? ` — ${friendlyStepDetail(s.step as "roadmap" | "workout" | "nutrition", s.detail)}` : ""}`);
      block = {
        type: "ACTION_RESULT",
        message: allOk
          ? "Đã tạo và kích hoạt lộ trình, chương trình tập và mục tiêu dinh dưỡng thật trên hệ thống."
          : canRetry
            ? "Một số phần chưa tạo được — các phần còn lại đã được tạo thật. Bạn có thể bấm Xác nhận lại để thử lại CHỈ các phần chưa tạo; các phần đã tạo sẽ không bị tạo lại."
            : "Một số phần chưa tạo được — xem chi tiết bên dưới, các phần còn lại vẫn đã được tạo thật.",
        steps: summaryLines,
        nextUrl: "/client/dashboard",
      };
    } else if (action.kind === "PT_CLIENT_ACTION_PROPOSAL") {
      // Duyệt = một xác nhận CÓ KIỂM TOÁN, không hơn: fitness-service kiểm lại quan hệ PT -> client NGAY BÂY GIỜ và ghi dòng audit; không gửi tin nhắn nào và không đụng dữ liệu client. Nội dung bản nháp chỉ hiện sau khi bước đó thành công.
      const proposals = (Array.isArray(payload.proposals) ? payload.proposals : []) as Array<{ type: string; title: string; body: string }>;
      try {
        await fitnessAgentDeps.tools.recordPtProposalDecision(identity, String(payload.clientUserId), {
          decision: "APPROVED", proposalId: action.id, proposalTypes: [...new Set(proposals.map((p) => p.type))],
          basedOnCount: Array.isArray(payload.basedOn) ? payload.basedOn.length : 0,
        });
        block = {
          type: "ACTION_RESULT",
          message: `Đã ghi nhận bạn duyệt đề xuất cho ${payload.clientLabel}. Mình chưa gửi gì cho client và chưa thay đổi dữ liệu nào của họ — dưới đây là nội dung bạn có thể dùng.`,
          steps: proposalLines(proposals as any),
        };
      } catch (err: any) {
        if (err?.status === 403) {
          // kết thúc: quan hệ không còn; không hiện bản nháp của client nữa
          block = { type: "ACTION_RESULT", message: "Không ghi nhận được việc duyệt: bạn không còn quan hệ huấn luyện đang hiệu lực (ACTIVE) với client này nên mình không hiển thị nội dung đề xuất.", steps: [] };
        } else {
          retryable = true;
          block = { type: "ACTION_RESULT", message: "Chưa ghi nhận được việc duyệt do lỗi hệ thống — bạn thử xác nhận lại sau ít phút.", steps: [] };
        }
      }
    } else if (action.kind === "SAVE_GENERATED_PLAN") {
      // weeklySchedule đã được resolve sang exerciseId thật lúc đề xuất (xem proposeSaveGeneratedPlan): cái được xác nhận ở đây đúng là cái đã xem trước, không có bước sinh lại/khớp lại nào có thể lệch với cái người dùng thực sự đã thấy và đồng ý.
      try {
        const result = await fitnessAgentDeps.tools.importAiPlanToSchedule(identity, {
          sourcePlanId: action.id, sourcePlanName: "Lịch tập vừa đề xuất",
          goal: payload.goal, durationWeeks: 8, daysPerWeek: payload.daysPerWeek,
          startDate: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date()),
          repeatWeeks: 8, weeklySchedule: payload.weeklySchedule, replaceExisting: true,
        });
        block = { type: "ACTION_RESULT", message: "Đã lưu lịch tập vào hệ thống, thay thế lịch tập chưa hoàn thành hiện tại.",
          steps: [`✅ Chương trình tập — ${(result as any).message ?? "đã lưu"}`], nextUrl: "/client/training" };
      } catch (err: any) {
        retryable = true;
        block = { type: "ACTION_RESULT", message: `Không lưu được lịch tập — ${err?.message ?? "lỗi không xác định"}.`,
          steps: [`❌ Chương trình tập — ${friendlyStepDetail("workout", err?.message) ?? "lỗi không xác định"}`], nextUrl: "/client/training" };
      }
    } else if (action.kind === "CREATE_WORKOUT_PLAN") {
      // Cùng ranh giới lưu như SAVE_GENERATED_PLAN ở trên (importAiPlanToSchedule): cái được xác nhận ở đây đúng là cái xem trước/sửa lần cuối (xem proposeWorkoutPlan/tryReviseWorkoutPlanDraft), không có bước sinh lại riêng nào có thể lệch với cái người dùng đã thấy và đồng ý.
      // importAiPlanToSchedule idempotent theo (userId, sourcePlanId): xác nhận lặp lại cùng action này chỉ cho ra một lần ghi logic.
      // Bản nháp AI còn GENERATING chưa có schedule: từ chối thay vì import một plan rỗng.
      if (payload.phase === "GENERATING" || !Array.isArray(payload.weeklySchedule) || payload.weeklySchedule.length === 0) {
        throw fail("Lịch tập chưa sẵn sàng để lưu — vui lòng đợi AI tạo xong.", 409);
      }
      try {
        const result = await fitnessAgentDeps.tools.importAiPlanToSchedule(identity, {
          sourcePlanId: action.id, sourcePlanName: "Lịch tập do AI Coach tạo",
          goal: payload.goal ?? "MUSCLE_GAIN", durationWeeks: 8, daysPerWeek: payload.weeklySchedule.length,
          startDate: todayHcm(),
          repeatWeeks: 8, weeklySchedule: payload.weeklySchedule, replaceExisting: true,
          // M7: mẫu thứ trong tuần đã xem lại; thiếu nó thì import xếp các ngày vào ngày liên tiếp từ startDate.
          ...(Array.isArray(payload.selectedWeekdays) && payload.selectedWeekdays.length === payload.weeklySchedule.length ? { selectedWeekdays: payload.selectedWeekdays } : {}),
        });
        block = { type: "ACTION_RESULT", message: "Đã lưu lịch tập vào hệ thống, thay thế lịch tập chưa hoàn thành hiện tại.",
          steps: [`✅ Chương trình tập — ${(result as any).message ?? "đã lưu"}`], nextUrl: "/client/training" };
      } catch (err: any) {
        retryable = true;
        block = { type: "ACTION_RESULT", message: `Không lưu được lịch tập — ${err?.message ?? "lỗi không xác định"}.`,
          steps: [`❌ Chương trình tập — ${friendlyStepDetail("workout", err?.message) ?? "lỗi không xác định"}`], nextUrl: "/client/training" };
      }
    } else if (action.kind === "CREATE_NUTRITION_PLAN") {
      // Ranh giới lưu thật: CÙNG endpoint fitness-service mà POST /plans/:planId/save-to-nutrition tự gọi (plan.controller.ts::saveNutritionPlan), được gọi thẳng ở đây vì ai-service đã có requestService cho đúng việc này.
      // Lấy lại dòng Plan mới (thay vì tin payload.content đã cache) để plan bị archive/đổi giữa lúc xem trước và xác nhận bị phát hiện, phản chiếu tiền lệ "kiểm lại trước khi thực thi" ở nơi khác trong file.
      if (payload.phase !== "PREVIEW") {
        throw fail("Thực đơn chưa sẵn sàng để lưu — vui lòng đợi tính toán xong.", 409);
      }
      // Kiểm lại trước khi ghi (M3): plan vẫn phải khớp mục tiêu có thẩm quyền mà nó được sinh ra theo. Nếu một điều chỉnh cycle được chấp nhận giữa lúc xem trước và xác nhận thì chương trình sẽ lặng lẽ lệch với goal đang hoạt động của người dùng. Fail closed.
      const currentTarget = await resolveNutritionTarget(identity);
      if (!currentTarget.ok || !sameTarget(currentTarget.target, (payload as NutritionDraftPayload).target)) {
        throw fail("Mục tiêu dinh dưỡng của bạn đã thay đổi (hoặc chưa xác minh được) kể từ khi tạo thực đơn — hãy nhờ mình tạo lại thực đơn theo mục tiêu mới.", 409);
      }
      try {
        const plan = await conversationRepository.findNutritionPlanById(payload.planId);
        if (!plan || plan.status !== PlanStatus.COMPLETED || (plan as any).archivedAt) {
          throw new Error("Kế hoạch dinh dưỡng không còn hợp lệ để lưu");
        }
        const planContent = plan.plan as any;
        // Cái được lưu phải đúng là cái đã xem trước.
        if (payload.contentHash && hashNutritionContent(planContent) !== payload.contentHash) {
          throw new Error("Nội dung thực đơn đã thay đổi sau khi bạn xem — hãy nhờ mình tạo lại để xem bản mới");
        }
        const savedViolations = findExclusionViolations(planContent, ((payload as NutritionDraftPayload).constraints?.exclusions ?? []).map((e) => e.key));
        if (savedViolations.length > 0) throw new Error(`Thực đơn chứa thực phẩm đã loại trừ (${savedViolations.slice(0, 3).join(", ")}) nên không được lưu`);
        // forceArchive: the saved menu REPLACES the one in use, like the web save dialog's default ("Thay thế kế hoạch đang
        // áp dụng") and like a saved workout plan. Without it every "tạo thực đơn" + confirm added one more ACTIVE program
        // (REAL HTTP 2026-12-06: 3 saves -> 3 ACTIVE programs) while every screen only ever shows the newest one.
        const result = await fitnessAgentDeps.tools.saveNutritionPlanFromAiPlan(identity, {
          sourcePlanId: plan.id, sourcePlanName: plan.name, goal: plan.goal, durationWeeks: plan.durationWeeks,
          mealsPerDay: plan.mealsPerDay, repeatEnabled: false, forceArchive: true,
          weeklySchedule: planContent.weeklySchedule, dailyCaloriesTarget: planContent.dailyCaloriesTarget,
          proteinTargetGrams: planContent.proteinTargetGrams, carbTargetGrams: planContent.carbTargetGrams, fatTargetGrams: planContent.fatTargetGrams,
        });
        // fitness-service answers { success, data: { alreadyExists, ... } }; its English `message` is not shown to the user.
        const saved = ((result as any)?.data ?? result) as { alreadyExists?: boolean };
        block = { type: "ACTION_RESULT", message: saved?.alreadyExists ? "Thực đơn này đã được lưu trước đó." : "Đã lưu thực đơn mới, thay cho thực đơn đang áp dụng.", nextUrl: "/client/nutrition" };
      } catch (err: any) {
        retryable = true;
        block = { type: "ACTION_RESULT", message: `Không lưu được thực đơn — ${err?.message ?? "lỗi không xác định"}.`, nextUrl: "/client/nutrition" };
      }
    } else if (action.kind === "ROADMAP_ADVANCE") {
      try {
        await fitnessAgentDeps.tools.advanceRoadmapPhase(identity, payload.roadmapId as string);
        // advanceRoadmap có thể trả 200-OK mà không đổi gì: đã xác nhận trực tiếp, hai lý do no-op khác nhau với đúng cùng HTTP response: (1) phase vẫn còn cycle ACTIVE, hoặc (2) cycle gần nhất đóng mà không có CycleAssessment COMPLETED (ví dụ quá ít buổi đã ghi để đánh giá: "insufficient data"),
        // mà engine thật coi là BLOCKED_PENDING_REVIEW/no-op chứ không phải lỗi. Kiểm phase active có thật sự đổi không, và phân biệt lý do no-op nào áp dụng để thông báo luôn đúng thay vì lúc nào cũng đổ lỗi "vẫn còn đang hoạt động".
        const after = await fitnessAgentDeps.tools.getCurrentRoadmap(identity);
        const newActivePhaseId = (after as any).activePhase?.id ?? null;
        if (newActivePhaseId && newActivePhaseId !== payload.activePhaseIdBefore) {
          block = { type: "ACTION_RESULT", message: "Đã chuyển lộ trình sang giai đoạn tiếp theo.", nextUrl: "/client/dashboard" };
        } else if ((after as any).activeCycle) {
          block = { type: "ACTION_RESULT", message: "Chưa chuyển được giai đoạn — chu kỳ tập hiện tại vẫn đang chạy (ACTIVE), cần hoàn thành trước khi chuyển giai đoạn.", nextUrl: "/client/dashboard" };
        } else {
          block = { type: "ACTION_RESULT", message: "Chưa chuyển được giai đoạn — chu kỳ tập gần nhất chưa có đánh giá đầy đủ (ví dụ chưa đủ buổi tập được ghi nhận), cần dữ liệu tập luyện thật trước khi có thể chuyển giai đoạn.", nextUrl: "/client/dashboard" };
        }
      } catch (err: any) {
        block = { type: "ACTION_RESULT", message: `Không chuyển được giai đoạn — ${err?.message ?? "lỗi không xác định"}.`, nextUrl: "/client/dashboard" };
      }
    } else if (action.kind === "ROADMAP_REBUILD") {
      try {
        await fitnessAgentDeps.tools.applyRoadmapRebuild(identity, payload.roadmapId as string, payload.assessmentId as string);
        block = { type: "ACTION_RESULT", message: "Đã xây lại lộ trình với các giai đoạn mới.", nextUrl: "/client/dashboard" };
      } catch (err: any) {
        block = { type: "ACTION_RESULT", message: `Không xây lại được lộ trình — ${err?.message ?? "lỗi không xác định"}.`, nextUrl: "/client/dashboard" };
      }
    } else if (action.kind === "ROADMAP_ARCHIVE") {
      try {
        await fitnessAgentDeps.tools.archiveRoadmap(identity, payload.roadmapId as string);
        block = { type: "ACTION_RESULT", message: "Đã lưu trữ lộ trình.", nextUrl: "/client/dashboard" };
      } catch (err: any) {
        block = { type: "ACTION_RESULT", message: `Không lưu trữ được lộ trình — ${err?.message ?? "lỗi không xác định"}.`, nextUrl: "/client/dashboard" };
      }
    } else if (action.kind === "CYCLE_COMPLETE") {
      try {
        const result = await fitnessAgentDeps.tools.completeCycle(identity, payload.cycleId as string);
        const decision = (result as any).decision as string | null;
        const decisionLabel = decision ? (TRAINING_DECISION_LABEL_VI[decision] ?? decision) : null;
        block = { type: "ACTION_RESULT", message: `Đã hoàn thành chu kỳ tập.${decisionLabel ? ` Kết quả đánh giá: ${decisionLabel}.` : ""}`, nextUrl: "/client/training" };
      } catch (err: any) {
        block = { type: "ACTION_RESULT", message: `Không hoàn thành được chu kỳ tập — ${err?.message ?? "lỗi không xác định"}.`, nextUrl: "/client/training" };
      }
    } else if (action.kind === "CYCLE_CANCEL") {
      try {
        await fitnessAgentDeps.tools.cancelCycle(identity, payload.cycleId as string);
        block = { type: "ACTION_RESULT", message: "Đã hủy chu kỳ tập.", nextUrl: "/client/training" };
      } catch (err: any) {
        block = { type: "ACTION_RESULT", message: `Không hủy được chu kỳ tập — ${err?.message ?? "lỗi không xác định"}.`, nextUrl: "/client/training" };
      }
    } else if (action.kind === "SEND_PLAN_TO_PT_REVIEW") {
      // API Plan Review thông thường làm việc thật và các kiểm tra thật (hợp đồng ACTIVE được kiểm lại phía server, guard version, mỗi plan một yêu cầu mở). Idempotency key suy ra từ chính action ĐÃ XÁC NHẬN này, nên thử lại / bấm đúp / mất response sẽ phát lại cùng request thay vì tạo thêm cái khác.
      // Chỉ báo thành công khi API nói vậy.
      const programName = payload.programName ?? "Kế hoạch tập hiện tại";
      const ptLabel = payload.ptName ? `PT ${payload.ptName}` : "PT của bạn";
      try {
        const res = await fitnessAgentDeps.tools.submitPlanReview(identity, {
          ptUserId: String(payload.ptUserId), programId: String(payload.programId),
          ...(typeof payload.programVersion === "number" ? { expectedVersion: payload.programVersion } : {}),
          idempotencyKey: `agent-action-${action.id}`,
        });
        block = {
          type: "ACTION_RESULT", ok: true,
          message: res.replayed
            ? `Kế hoạch “${programName}” đã được gửi cho ${ptLabel} trước đó — mình không gửi trùng.`
            : `Đã gửi kế hoạch “${programName}” cho ${ptLabel}. Bạn sẽ thấy phản hồi của PT tại trang Nhật ký tập.`,
          nextUrl: "/client/training",
        };
      } catch (err: any) {
        const status = Number(err?.status ?? 503);
        // Tạm thời (mạng / 5xx): trả action về PENDING để người dùng thử lại CÙNG lần xác nhận. Từ chối dứt khoát (plan cũ, hợp đồng đã kết thúc, không phải plan của bạn): không thử lại được, lặp lại sẽ lỗi y như cũ.
        retryable = status >= 500;
        const message = status === 409
          ? "Kế hoạch đã thay đổi so với bản bạn đã xác nhận, nên mình chưa gửi gì cả. Hãy yêu cầu gửi lại để xem bản mới nhất."
          : status === 403 || status === 404
            ? `Mình chưa gửi được: bạn không còn hợp đồng PT hiệu lực với ${ptLabel} hoặc kế hoạch không còn khả dụng. Chưa có gì được gửi.`
            : "Mình chưa gửi được kế hoạch cho PT lúc này (lỗi tạm thời). Chưa có gì được gửi — bạn có thể bấm Xác nhận lại.";
        block = { type: "ACTION_RESULT", ok: false, message, nextUrl: "/client/training" };
      }
    } else if (action.kind === "NUTRITION_LOG_MEAL") {
      try {
        await fitnessAgentDeps.tools.createNutritionLog(identity, {
          mealType: payload.mealType, foodName: payload.foodName,
          calories: payload.calories, protein: payload.protein, carbs: payload.carbs, fats: payload.fats,
        });
        block = { type: "ACTION_RESULT", message: `Đã ghi lại "${payload.foodName}" vào nhật ký dinh dưỡng.`, nextUrl: "/client/nutrition" };
      } catch (err: any) {
        block = { type: "ACTION_RESULT", message: `Không ghi lại được bữa ăn — ${err?.message ?? "lỗi không xác định"}.`, nextUrl: "/client/nutrition" };
      }
    } else if (action.kind === "WORKOUT_START" || action.kind === "WORKOUT_SKIP" || action.kind === "WORKOUT_CANCEL") {
      const VERB: Record<string, string> = { WORKOUT_START: "bắt đầu", WORKOUT_SKIP: "bỏ qua", WORKOUT_CANCEL: "hủy" };
      try {
        if (action.kind === "WORKOUT_START") await fitnessAgentDeps.tools.startWorkoutSchedule(identity, payload.scheduleId as string);
        else if (action.kind === "WORKOUT_SKIP") await fitnessAgentDeps.tools.skipWorkoutSchedule(identity, payload.scheduleId as string);
        else await fitnessAgentDeps.tools.cancelWorkoutSchedule(identity, payload.scheduleId as string);
        block = { type: "ACTION_RESULT", message: `Đã ${VERB[action.kind]} buổi tập hôm nay.`, nextUrl: "/client/training" };
      } catch (err: any) {
        block = { type: "ACTION_RESULT", message: `Không ${VERB[action.kind]} được buổi tập — ${err?.message ?? "lỗi không xác định"}.`, nextUrl: "/client/training" };
      }
    } else if (action.kind === "SUBSTITUTE_SAVED_EXERCISE") {
      // Real Bug D fix: lần ghi DUY NHẤT hàm này làm là đổi một exerciseId cho mỗi ngày được chọn, qua PATCH /workouts/program-exercises/:id đã có và đã validate (quyền sở hữu + validateExerciseIds đều được fitness-service kiểm lại phía server, không tin từ payload này).
      // Không có gì khác của các dòng đó đổi. Mỗi ngày độc lập và idempotent (patch lại cùng exerciseId là no-op), nên lỗi một phần có thể thử lại an toàn mà không áp lại các ngày đã thành công.
      const occurrences = (payload.occurrences ?? []) as Array<{ programExerciseId: string; dayNumber: number; dayTitle: string | null }>;
      const results: { dayNumber: number; dayTitle: string | null; ok: boolean; detail?: string }[] = [];
      for (const occ of occurrences) {
        try {
          await fitnessAgentDeps.tools.updateProgramExercise(identity, occ.programExerciseId, payload.newExerciseId as string);
          results.push({ dayNumber: occ.dayNumber, dayTitle: occ.dayTitle, ok: true });
        } catch (err: any) {
          results.push({ dayNumber: occ.dayNumber, dayTitle: occ.dayTitle, ok: false, detail: err?.message ?? "lỗi không xác định" });
        }
      }
      const allOk = results.every((r) => r.ok);
      const anyOk = results.some((r) => r.ok);
      retryable = !allOk; // every failed day can be retried by re-confirming; already-applied days are idempotent to repeat
      const lines = results.map((r) => `${r.ok ? "✅" : "❌"} Buổi ${r.dayNumber}${r.dayTitle ? ` (${r.dayTitle})` : ""}${r.detail ? ` — ${r.detail}` : ""}`);
      block = {
        type: "ACTION_RESULT",
        message: allOk
          ? `Đã đổi "${payload.oldExerciseName}" thành "${payload.newExerciseName}" trong lịch tập đang áp dụng của bạn.`
          : anyOk
            ? `Đã đổi được một phần — các buổi còn lỗi có thể xác nhận lại để thử lại.`
            : `Không đổi được bài tập — ${results[0]?.detail ?? "lỗi không xác định"}.`,
        steps: lines,
        nextUrl: "/client/training",
      };
    } else throw fail("Unsupported action");
    return { block, retryable };
  },
  /**
   * Đường thay thế thực phẩm (docs/agentic-fitness/01_NUTRITION_AGENT_TOOLS_PLAN.md): cố ý KHÔNG đi qua prepare()/execute(): rủi ro THẤP (miễn phí, hoàn tác được, tương đương dinh dưỡng, không bao giờ đụng mục tiêu calo/macro), đã xác nhận với product owner là áp dụng ngay trong một lượt.
   * Trả null (không bao giờ ném) với mọi thứ không rõ là yêu cầu thay thế, để nơi gọi rơi xuống pipeline chat thường như một intent PT/PROGRAM/SELECT không nhận diện được.
   */
  async trySubstitution(question: string, identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    const extraction = await fitnessAgentDeps.extractFoodSubstitutionIntent(question, identity.userId);
    if (!extraction || !extraction.isFoodSubstitutionRequest || !extraction.currentFoodMention) return null;
    await ownSession(identity, sessionId);
    const result = await fitnessAgentDeps.tools.substituteMealItem(identity, {
      currentFoodMention: extraction.currentFoodMention,
      desiredFoodMention: extraction.desiredFoodMention,
      mealHint: extraction.mealHint,
    });
    const block: AgentBlock = { type: "SUBSTITUTE_RESULT", ...result };
    let answer: string;
    if (result.status === "APPLIED") answer = (result as any).message;
    else if (result.status === "AMBIGUOUS_MEAL" || result.status === "AMBIGUOUS_ITEM") {
      const list = ((result as any).candidates ?? [])
        .map((c: any) => `• ${c.label ?? c.itemName}`)
        .join("\n");
      answer = `${(result as any).message}\n${list}\n\nHãy nói rõ hơn (ví dụ nêu tên bữa) rồi thử lại.`;
    } else answer = (result as any).message;
    return { answer, blocks: [block] };
  },
  // "ghi lại tôi vừa ăn phở bò": cùng tiền lệ LLM-chỉ-trích-CÁC-ĐỀ-CẬP như trySubstitution ở trên, nhưng đi qua propose -> confirm (khác thay thế) vì nó tạo một mục log hoàn toàn mới thay vì chỉnh một mục đã lên kế hoạch có giới hạn.
  // Calo/macro thật luôn đến từ fitnessAgentTools.searchFood (catalog thật), không bao giờ từ kết quả trích của LLM.
  async tryMealLog(question: string, identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    const extraction = await fitnessAgentDeps.extractMealLogIntent(question, identity.userId);
    if (!extraction || !extraction.isMealLogRequest || !extraction.foodMention) return null;
    await ownSession(identity, sessionId);
    const food = await fitnessAgentDeps.tools.searchFood(identity, extraction.foodMention);
    if (!food) {
      return {
        answer: `Mình không tìm thấy "${extraction.foodMention}" trong thư viện món ăn để ghi lại chính xác calo/macro. Bạn có thể mô tả món khác, hoặc tự thêm trong trang Dinh dưỡng.`,
        blocks: [],
      };
    }
    const multiplier = extraction.quantityMultiplier ?? 1;
    const vietnamHour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Ho_Chi_Minh", hour: "numeric", hour12: false }).format(new Date()));
    const mealType = extraction.mealType ?? (vietnamHour < 10 ? "breakfast" : vietnamHour < 14 ? "lunch" : vietnamHour < 18 ? "snack" : "dinner");
    const logPayload = {
      mealType, foodName: food.name,
      calories: Math.round(food.calories * multiplier),
      protein: Math.round(food.protein * multiplier * 10) / 10,
      carbs: Math.round(food.carbs * multiplier * 10) / 10,
      fats: Math.round(food.fats * multiplier * 10) / 10,
    };
    const action = await prisma.fitnessAgentAction.create({
      data: {
        userId: identity.userId, sessionId, recommendationId: null,
        kind: "NUTRITION_LOG_MEAL", risk: agentActionRisk("NUTRITION_LOG_MEAL"),
        payload: logPayload,
        expiresAt: new Date(Date.now() + 15 * 60000),
      },
    });
    const MEAL_TYPE_LABEL_VI: Record<string, string> = { breakfast: "Bữa sáng", lunch: "Bữa trưa", dinner: "Bữa tối", snack: "Bữa phụ" };
    return {
      answer: `Mình sẽ ghi lại "${food.name}"${multiplier !== 1 ? ` (x${multiplier})` : ""} vào ${MEAL_TYPE_LABEL_VI[mealType]} — khoảng ${logPayload.calories} kcal, ${logPayload.protein}g đạm, ${logPayload.carbs}g carb, ${logPayload.fats}g béo. Xác nhận nếu đúng.`,
      blocks: [{
        type: "ACTION_CONFIRMATION", actionId: action.id, kind: "NUTRITION_LOG_MEAL", risk: action.risk,
        title: food.name,
        summary: { ...logPayload, mealTypeLabel: MEAL_TYPE_LABEL_VI[mealType] },
        expiresAt: action.expiresAt.toISOString(),
        note: "Số liệu calo/macro lấy từ thư viện món ăn thật — có thể không khớp 100% cách bạn chế biến, bạn có thể sửa lại sau trong trang Dinh dưỡng.",
      }],
    };
  },
  /**
   * Đánh giá cycle qua chat (docs/agentic-fitness/01_NUTRITION_AGENT_TOOLS_PLAN.md, phase C): bọc NGUYÊN evaluateCycle() CÓ SẴN (cùng lời gọi mà inbody-reassessment.service.ts đã dùng; không có logic quyết định mới ở đây) và định dạng các aiSummary/nutritionAiHeadline/nutritionAiExplanation đã tính sẵn
   * (sinh một lần trong lời gọi ai-service của chính evaluateCycle) thành câu trả lời chat: không cần lời gọi LLM riêng cho bước định dạng này. Với người dùng là chỉ-đọc (chấp nhận/từ chối là một lượt REVIEW riêng), nên chạy thẳng không qua prepare()/confirm(), như PT_RECOMMENDATIONS.
   */
  async tryEvaluateCycle(identity: AgentIdentity): Promise<{ answer: string; blocks: AgentBlock[] }> {
    let active: Awaited<ReturnType<typeof fitnessAgentDeps.tools.getActiveCycle>>;
    try {
      active = await fitnessAgentDeps.tools.getActiveCycle(identity);
    } catch (err: any) {
      if (err.status === 404) return { answer: "Bạn chưa có chu kỳ tập nào đang hoạt động.", blocks: [] };
      throw err;
    }
    const assessment = await fitnessAgentDeps.tools.evaluateCycle(identity, active.cycle.id);
    const trainingLabel = assessment.decision ? (TRAINING_DECISION_LABEL_VI[assessment.decision] ?? assessment.decision) : "Chưa xác định";
    let answer = `Đánh giá chu kỳ tập: ${trainingLabel}.`;
    if (assessment.aiSummary) answer += ` ${assessment.aiSummary}`;
    if (assessment.nutritionDecision) {
      const nutritionLabel = NUTRITION_DECISION_LABEL_VI[assessment.nutritionDecision] ?? assessment.nutritionDecision;
      answer += `\n\nDinh dưỡng: ${nutritionLabel}.`;
      if (assessment.nutritionAiHeadline) answer += ` ${assessment.nutritionAiHeadline}`;
      if (assessment.nutritionAiExplanation) answer += ` ${assessment.nutritionAiExplanation}`;
    }
    const pending: string[] = [];
    if (assessment.userDecision === "PENDING" && assessment.decision) pending.push("tập luyện");
    if (assessment.nutritionUserDecision === "PENDING" && assessment.nutritionDecision) pending.push("dinh dưỡng");
    if (pending.length) answer += `\n\nBạn có thể nói "chấp nhận" hoặc "từ chối" cho đề xuất ${pending.join(" và ")}.`;
    return { answer, blocks: [{ type: "CYCLE_EVALUATION_RESULT", ...assessment }] };
  },
  /**
   * Chấp nhận/từ chối qua chat (docs/agentic-fitness/01_NUTRITION_AGENT_TOOLS_PLAN.md, phase D): bọc NGUYÊN các endpoint accept/reject có sẵn (cùng logic đổi đơn thuốc thật mà nút Accept/Reject của TrainingCyclePage gọi). Là thay đổi đơn thuốc thật, nên khác thay thế, giữ luồng prepare()/confirm()/execute():
   * hàm này chỉ trả ACTION_CONFIRMATION, không tự áp dụng gì. Không bao giờ đoán đích nào (training/nutrition) khi cả hai đang chờ mà tin nhắn không nói: hỏi lại, cùng quy tắc xử lý bữa mơ hồ của trySubstitution.
   */
  async tryReviewRecommendation(
    decision: "ACCEPT" | "REJECT",
    target: "TRAINING" | "NUTRITION" | undefined,
    identity: AgentIdentity,
    sessionId: string,
  ): Promise<{ answer: string; blocks: AgentBlock[] }> {
    let active: Awaited<ReturnType<typeof fitnessAgentDeps.tools.getActiveCycle>>;
    try {
      active = await fitnessAgentDeps.tools.getActiveCycle(identity);
    } catch (err: any) {
      if (err.status === 404) return { answer: "Bạn chưa có chu kỳ tập nào đang hoạt động.", blocks: [] };
      throw err;
    }
    let assessment: Awaited<ReturnType<typeof fitnessAgentDeps.tools.getLatestAssessment>>;
    try {
      assessment = await fitnessAgentDeps.tools.getLatestAssessment(identity, active.cycle.id);
    } catch (err: any) {
      if (err.status === 404) return { answer: "Chưa có đánh giá nào cho chu kỳ hiện tại — hãy yêu cầu đánh giá trước.", blocks: [] };
      throw err;
    }
    const trainingPending = assessment.userDecision === "PENDING" && !!assessment.decision;
    const nutritionPending = assessment.nutritionUserDecision === "PENDING" && !!assessment.nutritionDecision;
    let resolvedTarget = target;
    if (!resolvedTarget) {
      if (trainingPending && nutritionPending) {
        return { answer: 'Cả đề xuất tập luyện và dinh dưỡng đều đang chờ. Bạn muốn xử lý đề xuất nào — nói rõ "tập luyện" hoặc "dinh dưỡng".', blocks: [] };
      }
      resolvedTarget = trainingPending ? "TRAINING" : nutritionPending ? "NUTRITION" : undefined;
    }
    if (!resolvedTarget) return { answer: "Hiện không có đề xuất nào đang chờ để chấp nhận hoặc từ chối.", blocks: [] };
    const isPending = resolvedTarget === "NUTRITION" ? nutritionPending : trainingPending;
    if (!isPending) {
      return { answer: `Đề xuất ${resolvedTarget === "NUTRITION" ? "dinh dưỡng" : "tập luyện"} hiện không có gì đang chờ xử lý.`, blocks: [] };
    }
    const kind: AgentActionKind = `${decision === "ACCEPT" ? "ACCEPT" : "REJECT"}_${resolvedTarget}_RECOMMENDATION` as AgentActionKind;
    const action = await prisma.fitnessAgentAction.create({
      data: {
        userId: identity.userId, sessionId, recommendationId: null, kind, risk: agentActionRisk(kind),
        payload: { cycleId: active.cycle.id, assessmentId: assessment.id, target: resolvedTarget, decision },
        expiresAt: new Date(Date.now() + 15 * 60000),
      },
    });
    const block: AgentBlock = {
      type: "ACTION_CONFIRMATION", actionId: action.id, kind, risk: action.risk,
      title: `${decision === "ACCEPT" ? "Chấp nhận" : "Từ chối"} đề xuất ${resolvedTarget === "NUTRITION" ? "dinh dưỡng" : "tập luyện"}`,
      expiresAt: action.expiresAt.toISOString(),
      note: resolvedTarget === "NUTRITION"
        ? "Chấp nhận sẽ tạo phiên bản mục tiêu dinh dưỡng mới theo đề xuất."
        : "Chấp nhận sẽ ghi nhận đề xuất; áp dụng chương trình tập mới (nếu có) vẫn là bước riêng.",
    };
    return { answer: "Hãy kiểm tra thông tin bên dưới và xác nhận.", blocks: [block] };
  },
  /**
   * Tự động hoá của agent: "hãy tạo và gán lộ trình + plan tập + dinh dưỡng vào hệ thống". Mọi thứ bên dưới là CHỈ-ĐỌC (bản nháp roadmap AI thật + một ứng viên workout thật, đều là endpoint có sẵn mà GuidedRoadmapWizard.tsx / luồng đề xuất chương trình đã gọi): không có gì được tạo/kích hoạt
   * cho đến khi người dùng xác nhận tường minh qua luồng execute()/ACTION_CONFIRMATION thông thường bên dưới, như mọi lần ghi thật khác trong file này.
   */
  async proposePlanBundle(identity: AgentIdentity, sessionId: string, question?: string): Promise<{ answer: string; blocks: AgentBlock[] }> {
    const personalization = await fitnessAgentDeps.profileExtractor.extract(identity.userId, identity.authorizationHeader);
    const profile = personalization.profile;
    const missing: string[] = [];
    if (!profile.goal) missing.push("mục tiêu (giảm mỡ/tăng cơ/duy trì/hiệu suất)");
    if (profile.age == null) missing.push("tuổi");
    if (profile.heightCm == null) missing.push("chiều cao");
    if (profile.currentWeightKg == null) missing.push("cân nặng");
    if (!profile.gender) missing.push("giới tính");
    // 2026-11-09 (user test on AWS): the bundle's nutrition step needs activityLevel; without it the user confirmed, and only
    // AFTER confirming read "Chưa tạo được mục tiêu dinh dưỡng vì thiếu dữ liệu hồ sơ (activityLevel)". Ask first instead.
    if (!profile.activityLevel) missing.push("mức độ vận động (Hồ sơ → Mức độ hoạt động)");
    if (missing.length > 0) {
      return {
        answer: `Mình cần thêm vài thông tin trong hồ sơ của bạn trước khi lên lộ trình thật: ${missing.join(", ")}. Hãy cập nhật hồ sơ (hoặc đo InBody) rồi thử lại — mình sẽ không tự giả định số liệu cho một lộ trình sắp được kích hoạt thật.`,
        blocks: [],
      };
    }
    // Mỗi lúc chỉ một roadmap ACTIVE: fitness-service từ chối kích hoạt cái thứ hai ("Another roadmap is already ACTIVE"), điều mà người dùng chỉ biết sau khi xác nhận, dưới dạng "lỗi tạm thời" gây hiểu nhầm. Nói trước khi hiện bất kỳ thẻ nào;
    // kết thúc/archive roadmap hiện tại là quyết định vòng đời làm ở trang Journey, không bao giờ lặng lẽ từ thẻ này.
    const current = await fitnessAgentDeps.tools.getCurrentRoadmap(identity).catch(() => null);
    if (current?.roadmap) {
      const currentName = typeof (current.roadmap as any).name === "string" ? (current.roadmap as any).name : "hiện tại";
      return {
        answer: `Bạn đang có lộ trình "${currentName}" đang hoạt động, nên mình chưa tạo lộ trình mới được — mỗi lúc chỉ chạy một lộ trình. Nếu muốn đổi hướng, bạn có thể nói "điều chỉnh lộ trình" để mình sửa lộ trình đang chạy, hoặc vào trang Lộ trình để kết thúc/lưu trữ nó rồi nhắn lại "tạo lộ trình mới".`,
        blocks: [],
      };
    }
    const goalType = profile.goal as "WEIGHT_LOSS" | "MUSCLE_GAIN" | "MAINTENANCE" | "ATHLETIC_PERFORMANCE" | "RECOMPOSITION";

    // Hợp đồng thời gian: lời của chính người dùng (tin nhắn này, rồi các tin trước trong hội thoại, mới nhất trước) quyết định độ dài; chỉ khi họ không nói gì mới dùng mặc định có tên, và câu trả lời nói rõ điều đó.
    const earlier = await prisma.conversation.findMany({ where: { userId: identity.userId, sessionId }, orderBy: { createdAt: "desc" }, take: 8, select: { question: true } });
    const resolved = resolveRoadmapTimeframe([...(question ? [question] : []), ...earlier.map((c) => c.question)]);
    if ("ambiguous" in resolved) {
      return { answer: `Mình chưa chắc bạn muốn lộ trình dài bao lâu (${resolved.ambiguous}). Bạn cho mình một lựa chọn nhé — ví dụ “trong 12 tuần” hoặc “không giới hạn thời gian”.`, blocks: [] };
    }
    const timeframe = resolved.timeframe;
    const { draft, actualWeeks } = await generateRoadmapDraftForTimeframe(identity, goalType, timeframe);

    const preferredDays = profile.training?.preferredTrainingDays?.length
      ? profile.training.preferredTrainingDays
      : profile.training?.trainingDaysPerWeek
        ? Array.from({ length: Math.min(7, profile.training.trainingDaysPerWeek) }, (_, i) => i + 1)
        : [1, 3, 5];
    const preferences = AgentPreferencesSchema.parse({
      goal: goalType,
      days: preferredDays,
      sessionMinutes: 60,
    });
    let workoutCandidate: any = null;
    try {
      const programs = await fitnessAgentDeps.tools.findTrainingPrograms(identity, preferences);
      // Chỉ ứng viên xếp hạng cao nhất: luồng này là "tạo mọi thứ bằng một lần xác nhận", không phải thêm một vòng chọn giữa các chương trình (việc đó là của luồng PROGRAM_RECOMMENDATIONS có sẵn).
      workoutCandidate = programs.programs[0] ?? null;
    } catch (err: any) {
      // Không nghiêm trọng: phần roadmap + dinh dưỡng vẫn đề xuất được dù hiện không có template workout khớp.
      workoutCandidate = null;
    }

    const preview = await fitnessAgentDeps.tools.getNutritionTargetPreview(identity).catch(() => null);
    const nutritionPreview: NutritionPreview = preview && preview.status !== "insufficient_data" ? (preview as NutritionPreview) : null;
    const active = await fitnessAgentDeps.tools.getActiveCycle(identity).catch(() => null);
    const activeCycle = active?.cycle as any;
    const legacyCycle: LegacyCycle = activeCycle && !activeCycle.roadmapPhaseId
      ? { id: String(activeCycle.id), name: typeof activeCycle.name === "string" ? activeCycle.name : null, startDate: activeCycle.startDate ? String(activeCycle.startDate) : null }
      : null;

    const action = await prisma.fitnessAgentAction.create({
      data: {
        userId: identity.userId, sessionId, recommendationId: null,
        kind: "CREATE_PLAN_BUNDLE", risk: agentActionRisk("CREATE_PLAN_BUNDLE"),
        payload: { roadmapDraft: draft, workoutCandidate, preferences, timeframe, nutritionPreview, legacyCycle },
        expiresAt: new Date(Date.now() + 15 * 60000),
      },
    });

    const block = buildPlanBundleConfirmationBlock(draft, workoutCandidate, action.id, action.risk, action.expiresAt, nutritionPreview, legacyCycle);
    const timeframeNote = describeTimeframe(timeframe, actualWeeks);
    return {
      answer: draft?.summary
        ? `Đây là lộ trình mình đề xuất dựa trên hồ sơ thật của bạn:\n\n${draft.summary}\n\n${timeframeNote}\n\nKiểm tra chi tiết bên dưới và xác nhận nếu bạn muốn tạo thật.`
        : `${timeframeNote}\n\nKiểm tra thông tin bên dưới và xác nhận nếu bạn muốn tạo thật.`,
      blocks: [block],
    };
  },
  /**
   * ROADMAP_REVISION: tin nhắn tự do khi bản xem trước CREATE_PLAN_BUNDLE vẫn đang PENDING cho session này (xem nhánh `!intent.kind` của tryTurn). Sinh lại CÙNG bản xem trước chỉ-bản-nháp với chữ sửa của người dùng được thêm vào làm một mục `constraints`: trường có thật, được chấp nhận
   * của generateAiRoadmapDraftSchema (fitness-service) mà prompt roadmap-draft của ai-service đã đưa ra dạng "Ràng buộc khác: ..." (xem roadmap-draft.service.ts), nên không phải khả năng mới, chỉ là một nơi gọi mới của cái đã ảnh hưởng đến việc sinh. Không bao giờ đụng roadmap đang hoạt động: chấp nhận/kích hoạt chỉ xảy ra một lần,
   * ở bước xác nhận CREATE_PLAN_BUNDLE có sẵn, hoàn toàn không đổi. Trả null (không phải lỗi) khi không có bản xem trước plan-bundle đang chờ để sửa, để tryTurn rơi xuống dispatch thường với những tin nhắn thực sự không liên quan.
   */
  async tryReviseRoadmapDraft(question: string, identity: AgentIdentity, sessionId: string, given?: { id: string; risk: string; payload: unknown }): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    const trimmed = question.trim();
    if (!trimmed) return null;
    // A QUESTION about something else ("Squat đúng kỹ thuật thế nào?", "Tôi nên ăn gì…?") is not a revision of the roadmap: it used to be
    // appended to the draft's constraints and regenerate the roadmap. Only a message that also carries a revision wish is a revision.
    // (Accented text is matched accented: folding would read "thấy" as the revision verb "thay".)
    if (trimmed.includes("?")) {
      const accented = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test(trimmed);
      const wish = accented
        ? /(?:^|[\s,.;!?])(?:đổi|thay đổi|thay|thêm|bỏ|bớt|sửa|điều chỉnh|rút gọn|kéo dài|tránh|thay vì|trong \d+ (?:tuần|tháng))(?=$|[\s,.;!?])/iu.test(trimmed)
        : /\b(?:doi|thay|them|bo|bot|sua|dieu chinh|rut gon|keo dai|tranh|thay vi|trong \d+ (?:tuan|thang))\b/.test(normalizeAgentText(trimmed));
      if (!wish) return null;
    } else if (!isRoadmapRevisionStatement(trimmed)) {
      // Tìm thấy 2026-11-08 (người dùng tự test trong UI chat): khi có bản nháp bundle đang chờ, MỌI câu nói đều bị coi là sửa roadmap: "thực đơn tôi muốn có cá hồi" làm sinh lại roadmap ("Mình đã điều chỉnh lộ trình…"). Nay một câu phải nói về roadmap (động từ đổi, độ dài, một phase hay mục tiêu) thì mới sửa.
      return null;
    }
    const action = given ?? await prisma.fitnessAgentAction.findFirst({
      where: { userId: identity.userId, sessionId, kind: "CREATE_PLAN_BUNDLE", status: "PENDING", expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    if (!action) return null;
    const payload = action.payload as any;
    const goalType = payload?.roadmapDraft?.goalType;
    if (!goalType) return null;
    const priorConstraints: string[] = Array.isArray(payload.constraints) ? payload.constraints : [];
    const constraints = [...priorConstraints, trimmed].slice(-20); // generateAiRoadmapDraftSchema caps at 20
    // Hợp đồng thời gian sống sót qua lần sửa: timeframe đã lưu của bản nháp được giữ (không bao giờ cứng lại) trừ khi CHÍNH tin nhắn này đổi nó.
    const stated = parseRoadmapTimeframe(normalizeAgentText(trimmed));
    if (stated.kind === "AMBIGUOUS") {
      return { answer: `Mình chưa chắc bạn muốn lộ trình dài bao lâu (${stated.reason}). Bạn cho mình một lựa chọn nhé — ví dụ “trong 12 tuần” hoặc “không giới hạn thời gian”.`, blocks: [] };
    }
    const storedTimeframe: RoadmapTimeframe = payload.timeframe && typeof payload.timeframe === "object" && "source" in payload.timeframe
      ? payload.timeframe as RoadmapTimeframe
      : { source: "DEFAULT", weeks: DEFAULT_ROADMAP_TIMEFRAME_WEEKS };
    const timeframe: RoadmapTimeframe = stated.kind === "WEEKS" ? { source: "USER", weeks: stated.weeks, capped: stated.capped }
      : stated.kind === "UNLIMITED" ? { source: "UNLIMITED", weeks: null }
      : storedTimeframe;
    let draft: any;
    let actualWeeks = 0;
    try {
      ({ draft, actualWeeks } = await generateRoadmapDraftForTimeframe(identity, goalType, timeframe, constraints));
    } catch (err: any) {
      return { answer: `Mình chưa điều chỉnh được lộ trình lúc này — ${err?.message ?? "lỗi không xác định"}. Bạn thử lại sau ít phút, hoặc xác nhận lộ trình hiện tại nếu vẫn phù hợp.`, blocks: [] };
    }
    const expiresAt = new Date(Date.now() + 15 * 60000);
    await prisma.fitnessAgentAction.update({
      where: { id: action.id },
      data: { payload: { ...payload, roadmapDraft: draft, constraints, timeframe, lastTouchedAt: new Date().toISOString() }, expiresAt },
    });
    const block = buildPlanBundleConfirmationBlock(draft, payload.workoutCandidate, action.id, action.risk, expiresAt, payload.nutritionPreview ?? null, payload.legacyCycle ?? null);
    const timeframeNote = describeTimeframe(timeframe, actualWeeks);
    return {
      answer: draft?.summary
        ? `Mình đã điều chỉnh lộ trình theo yêu cầu của bạn:\n\n${draft.summary}\n\n${timeframeNote}\n\nKiểm tra lại bên dưới — bạn có thể tiếp tục yêu cầu điều chỉnh, hoặc xác nhận nếu đã ưng ý.`
        : `Mình đã điều chỉnh lộ trình theo yêu cầu của bạn. ${timeframeNote} Kiểm tra lại bên dưới và xác nhận nếu đã ưng ý.`,
      blocks: [block],
    };
  },
  /**
   * Real Bug D fix (2026-10-23): "thay bài child's pose bằng bài barbell row" trên WorkoutProgram active ĐÃ LƯU. Trả null (không phải lỗi) khi tin nhắn hoàn toàn không parse thành yêu cầu đổi có đích danh, để tryTurn rơi xuống guard từ chối trung thực có sẵn với mọi thứ nó không hiểu.
   * Mọi trường hợp NÓ parse được đều được trả lời trung thực ở đây: tìm thấy-và-xem-trước, mơ hồ, hoặc không thấy; không bao giờ một bảng bịa.
   */
  async trySubstituteSavedExercise(question: string, identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    const parsed = parseSubstituteSavedExerciseRequest(question);
    if (!parsed) return null;
    let program: any;
    try {
      program = await fitnessAgentDeps.tools.getCurrentProgram(identity);
    } catch (err: any) {
      logger.warn({ err: err?.message }, "[substitute-saved-exercise] failed to read current program");
      return null; // let the existing honest-refusal guard answer instead of silently failing here
    }
    if (!program) {
      // Không có WorkoutProgram thật, nhưng lịch người dùng đang xem có thể là một AI plan đã lưu (dự phòng "Kế hoạch AI đã lưu" của workout_schedule_context), vốn không có dòng WorkoutProgramExercise để PATCH. Nói thẳng điều đó thay vì lời từ chối chung "không đổi được qua chat".
      try {
        const plans = await conversationRepository.findPlansByUser(identity.userId, PlanStatus.COMPLETED, 5);
        const needle = normalizeAgentText(parsed.oldKeyword);
        const inSavedAiPlan = plans.some((p: any) => normalizeAgentText(JSON.stringify(p?.plan ?? {})).includes(needle));
        if (inSavedAiPlan) {
          return { answer: `Lịch bạn đang xem là kế hoạch AI đã lưu, chưa được gán vào lịch tập thật nên mình chưa đổi bài "${parsed.oldKeyword}" được. Bạn hãy gán kế hoạch vào lịch tập trước (nói "lưu lịch tập vào hệ thống"), rồi nhờ mình đổi bài lại nhé.`, blocks: [] };
        }
      } catch (err: any) {
        logger.warn({ err: err?.message }, "[substitute-saved-exercise] failed to read saved AI plans");
      }
      return null;
    }
    const matched = findOccurrencesByName(program, parsed.oldKeyword);
    if (matched.kind === "ambiguous") {
      return { answer: `Mình thấy nhiều bài khác nhau khớp với "${parsed.oldKeyword}" trong lịch tập của bạn: ${matched.names.join(", ")}. Bạn gõ lại đúng tên đầy đủ của bài muốn đổi giúp mình nhé.`, blocks: [] };
    }
    if (matched.kind === "none") {
      return { answer: `Mình không thấy bài "${parsed.oldKeyword}" trong lịch tập đang áp dụng của bạn.`, blocks: [] };
    }
    const target = await fitnessAgentDeps.tools.searchExerciseByName(identity, parsed.newKeyword).catch(() => null);
    if (!target) {
      return { answer: `Mình không tìm thấy bài "${parsed.newKeyword}" trong thư viện bài tập. Bạn thử lại với một tên khác được không?`, blocks: [] };
    }
    const { occurrences } = matched;
    const oldExerciseName = occurrences[0].exerciseName;
    const action = await prisma.fitnessAgentAction.create({ data: {
      userId: identity.userId, sessionId, recommendationId: null,
      kind: "SUBSTITUTE_SAVED_EXERCISE", risk: agentActionRisk("SUBSTITUTE_SAVED_EXERCISE" as AgentActionKind),
      payload: {
        oldExerciseName, newExerciseId: target.id, newExerciseName: target.exerciseName,
        allOccurrences: occurrences.map((o) => ({ programExerciseId: o.programExerciseId, dayNumber: o.dayNumber, dayTitle: o.dayTitle ?? null })),
        occurrences: occurrences.map((o) => ({ programExerciseId: o.programExerciseId, dayNumber: o.dayNumber, dayTitle: o.dayTitle ?? null })),
      },
      expiresAt: new Date(Date.now() + 15 * 60000),
    } });
    const dayList = occurrences.map((o) => `Buổi ${o.dayNumber}${o.dayTitle ? ` (${o.dayTitle})` : ""}`).join(", ");
    return {
      answer: `Mình sẽ đổi "${oldExerciseName}" thành "${target.exerciseName}" ở ${occurrences.length} buổi: ${dayList}. Nếu chỉ muốn áp dụng cho một hoặc vài buổi cụ thể, bạn nói ví dụ "chỉ buổi ${occurrences[0].dayNumber}" trước khi xác nhận. Kiểm tra bên dưới và bấm "Gán vào lịch tập" nếu đồng ý — nếu chưa, bài tập hiện tại vẫn giữ nguyên.`,
      blocks: [{
        type: "SUBSTITUTE_SAVED_EXERCISE_PREVIEW", actionId: action.id, risk: action.risk,
        oldExerciseName, newExerciseName: target.exerciseName,
        substituteDays: occurrences.map((o) => ({ dayNumber: o.dayNumber, title: o.dayTitle ?? null })),
        expiresAt: action.expiresAt.toISOString(),
      }],
    };
  },
  /**
   * "chỉ buổi 2" / "buổi 2 và 3" khi bản xem trước SUBSTITUTE_SAVED_EXERCISE vẫn đang PENDING: thu hẹp các ngày mà lần xác nhận cuối sẽ đụng. Trả null (không phải lỗi) khi không có bản nháp loại này đang chờ, hoặc tin nhắn không nêu ngày nào, để một tin nhắn không liên quan không bao giờ bị kiểm tra này nuốt lặng lẽ.
   */
  async tryReviseSubstituteSavedExerciseDraft(question: string, identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    const dayFilter = parseDayFilter(question);
    // "chỉ 1 buổi" / "một vài buổi" with no number: ask which, instead of letting it fall to general chat
    // (which fabricated a whole schedule table for exactly this message).
    const vagueDayRequest = !dayFilter && /\b(chi|mot|1|vai|buoi nao)\b.*\bbuoi\b|\bbuoi nao\b/.test(normalizeAgentText(question));
    if (!dayFilter && !vagueDayRequest) return null;
    const action = await prisma.fitnessAgentAction.findFirst({
      where: { userId: identity.userId, sessionId, kind: "SUBSTITUTE_SAVED_EXERCISE", status: "PENDING", expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    if (!action) return null;
    const payload = action.payload as any;
    if (!dayFilter) {
      const all = (payload.allOccurrences ?? payload.occurrences ?? []) as Array<{ dayNumber: number; dayTitle: string | null }>;
      return {
        answer: `Bài "${payload.oldExerciseName}" đang có ở: ${all.map((o) => `Buổi ${o.dayNumber}${o.dayTitle ? ` (${o.dayTitle})` : ""}`).join(", ")}. Bạn muốn đổi ở buổi nào? Hãy nhắn ví dụ "chỉ buổi ${all[0]?.dayNumber ?? 1}" rồi bấm "Gán vào lịch tập".`,
        blocks: [{
          type: "SUBSTITUTE_SAVED_EXERCISE_PREVIEW", actionId: action.id, risk: action.risk,
          oldExerciseName: payload.oldExerciseName, newExerciseName: payload.newExerciseName,
          substituteDays: (payload.occurrences ?? []).map((o: any) => ({ dayNumber: o.dayNumber, title: o.dayTitle ?? null })),
          expiresAt: action.expiresAt.toISOString(),
        }],
      };
    }
    const allOccurrences = (payload.allOccurrences ?? payload.occurrences ?? []) as Array<{ programExerciseId: string; dayNumber: number; dayTitle: string | null }>;
    const narrowed = allOccurrences.filter((o) => dayFilter.includes(o.dayNumber));
    if (!narrowed.length) {
      return { answer: `Lịch tập hiện không có buổi nào trong số ${dayFilter.join(", ")} chứa bài "${payload.oldExerciseName}" — bạn kiểm tra lại số buổi giúp mình nhé. Bản nháp hiện tại vẫn giữ nguyên.`, blocks: [] };
    }
    const expiresAt = new Date(Date.now() + 15 * 60000);
    await prisma.fitnessAgentAction.update({ where: { id: action.id }, data: { payload: { ...payload, occurrences: narrowed }, expiresAt } });
    const dayList = narrowed.map((o) => `Buổi ${o.dayNumber}${o.dayTitle ? ` (${o.dayTitle})` : ""}`).join(", ");
    return {
      answer: `Đã thu hẹp lại — mình sẽ chỉ đổi "${payload.oldExerciseName}" thành "${payload.newExerciseName}" ở ${narrowed.length} buổi: ${dayList}. Bấm "Gán vào lịch tập" để xác nhận.`,
      blocks: [{
        type: "SUBSTITUTE_SAVED_EXERCISE_PREVIEW", actionId: action.id, risk: action.risk,
        oldExerciseName: payload.oldExerciseName, newExerciseName: payload.newExerciseName,
        substituteDays: narrowed.map((o) => ({ dayNumber: o.dayNumber, title: o.dayTitle })),
        expiresAt: expiresAt.toISOString(),
      }],
    };
  },
  // "gán/lưu lịch tập [vừa tạo] vào hệ thống": câu trả lời chat "hãy tạo lịch tập" do recommendation_engine.ts sinh, một template XÁC ĐỊNH (hàm thuần của profile+câu hỏi) không bao giờ được lưu ở đâu: không dòng WorkoutPlan, không id. Nên "lưu cái bạn vừa cho tôi xem" nghĩa là:
  // tìm câu hỏi đã sinh ra nó (Conversation.routeIntent), chạy lại đúng phép tính xác định đó để tái tạo từng byte, resolve tên bài tự do với catalog thật (template không có exerciseId nào), và chỉ rồi mới dựng weeklySchedule thật, import được. Cái được xem trước ở đây đúng là cái sẽ được tạo khi xác nhận: không có bước sinh lại riêng.
  async proposeSaveGeneratedPlan(identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] }> {
    // Guard va chạm: một cụm "lưu/gán lịch tập" tự nhiên khớp regex của CHÍNH intent này ngay cả khi bản xem trước CREATE_WORKOUT_PLAN (cơ chế bản nháp riêng, mới hơn: xem proposeWorkoutPlan) vẫn đang chờ trong session; nếu không, cụm đó sẽ lặng lẽ cố dựng lại một câu trả lời recommendation_engine.ts cũ thay vì bản nháp mà người dùng đang nhìn.
    // Chuyển hướng tới bản nháp đang chờ thật thay vì tạo một action cạnh tranh. Cùng va chạm với bản xem trước SUBSTITUTE_SAVED_EXERCISE đang chờ: "gán vào lịch tập" ở đó nghĩa là "bấm nút Gán trên thẻ đó", không bao giờ "lưu một plan đã sinh".
    const pendingSubstitute = await prisma.fitnessAgentAction.findFirst({
      where: { userId: identity.userId, sessionId, kind: "SUBSTITUTE_SAVED_EXERCISE", status: "PENDING", expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    if (pendingSubstitute) {
      const p = pendingSubstitute.payload as any;
      return {
        answer: `Bạn đang có một thay đổi bài tập chờ xác nhận ("${p.oldExerciseName}" → "${p.newExerciseName}") — hãy bấm "Gán vào lịch tập" trên thẻ bên dưới để áp dụng, hoặc "Bỏ qua" để hủy.`,
        blocks: [{
          type: "SUBSTITUTE_SAVED_EXERCISE_PREVIEW", actionId: pendingSubstitute.id, risk: pendingSubstitute.risk,
          oldExerciseName: p.oldExerciseName, newExerciseName: p.newExerciseName,
          substituteDays: (p.occurrences ?? []).map((o: any) => ({ dayNumber: o.dayNumber, title: o.dayTitle ?? null })),
          expiresAt: pendingSubstitute.expiresAt.toISOString(),
        }],
      };
    }
    const pendingWorkoutPlan = await prisma.fitnessAgentAction.findFirst({
      where: { userId: identity.userId, sessionId, kind: "CREATE_WORKOUT_PLAN", status: "PENDING", expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    if (pendingWorkoutPlan) {
      const pendingPayload = pendingWorkoutPlan.payload as any;
      return {
        answer: "Bạn đang có một lịch tập vừa được tạo ở trên — hãy bấm \"Xác nhận\" trên thẻ đó để lưu, hoặc tiếp tục nhắn để chỉnh sửa trước khi lưu.",
        blocks: [buildWorkoutPlanPreviewBlock(pendingWorkoutPlan.id, pendingWorkoutPlan.risk, pendingWorkoutPlan.expiresAt, pendingPayload, [])],
      };
    }
    const WORKOUT_PLAN_INTENTS = ["workout_plan_request", "body_recomposition_request", "frequency_change_request", "combined_plan_request"];
    const sourceTurn = await prisma.conversation.findFirst({
      where: { userId: identity.userId, sessionId, routeIntent: { in: WORKOUT_PLAN_INTENTS } },
      orderBy: { createdAt: "desc" },
    });
    if (!sourceTurn) {
      return {
        answer: "Mình chưa thấy lịch tập nào bạn vừa nhờ mình tạo trong đoạn hội thoại này để lưu. Hãy nhờ mình tạo lịch tập trước (ví dụ: \"hãy tạo lịch tập cho tôi\"), sau đó nói lại \"gán vào lịch tập\" — mình sẽ lưu đúng lịch đó vào hệ thống.",
        blocks: [],
      };
    }
    const personalization = await fitnessAgentDeps.profileExtractor.extract(identity.userId, identity.authorizationHeader);
    const profile = personalization.profile;
    const routedIntent = intentRouter.route(sourceTurn.question, profile);
    const parsedInput = inputParser.parse(sourceTurn.question, profile);
    parsedInput.routeIntent = routedIntent.intent;
    parsedInput.goalHint = routedIntent.goalHint || parsedInput.goalHint;
    const recommendation = recommendationEngine.recommend(profile, parsedInput, "vi");
    const days = recommendation.workoutPlan?.days ?? [];
    if (!days.length) {
      return {
        answer: "Mình không tái tạo lại được lịch tập đã hiển thị trước đó. Bạn có thể nhờ mình tạo lại lịch tập rồi thử lưu lại.",
        blocks: [],
      };
    }
    // Resolve mỗi tên bài duy nhất một lần (không phải mỗi lần xuất hiện).
    const uniqueNames = [...new Set(days.flatMap(d => d.exercises.map(e => e.name)))];
    const resolutions = new Map<string, { id: string; exerciseName: string } | null>();
    await Promise.all(uniqueNames.map(async name => {
      resolutions.set(name, await fitnessAgentDeps.tools.searchExerciseByName(identity, name).catch(() => null));
    }));
    const unmatched = new Set<string>();
    const weeklySchedule = days.map(day => ({
      day: day.day, goal: day.goal,
      exercises: day.exercises.flatMap(e => {
        const match = resolutions.get(e.name);
        if (!match) { unmatched.add(e.name); return []; }
        return [{ exerciseId: match.id, name: match.exerciseName, order: e.order, sets: e.sets, reps: e.reps, restSeconds: e.restSeconds, note: e.note }];
      }),
    })).filter(d => d.exercises.length > 0);
    if (!weeklySchedule.length) {
      return {
        answer: "Mình không khớp được bài tập nào trong lịch vừa đề xuất với thư viện bài tập thật, nên chưa thể lưu. Bạn có thể nhờ mình tạo lại lịch tập với các bài phổ biến hơn.",
        blocks: [],
      };
    }
    const action = await prisma.fitnessAgentAction.create({
      data: {
        userId: identity.userId, sessionId, recommendationId: null,
        kind: "SAVE_GENERATED_PLAN", risk: agentActionRisk("SAVE_GENERATED_PLAN"),
        payload: { goal: profile.goal ?? "MUSCLE_GAIN", daysPerWeek: weeklySchedule.length, weeklySchedule },
        expiresAt: new Date(Date.now() + 15 * 60000),
      },
    });
    const unmatchedNote = unmatched.size > 0
      ? ` Lưu ý: ${unmatched.size} bài tập (${[...unmatched].join(", ")}) không khớp được với thư viện bài tập nên sẽ không có trong lịch được lưu.`
      : "";
    return {
      answer: `Mình sẽ lưu đúng lịch tập đã đề xuất (${weeklySchedule.length} ngày/tuần) vào lịch tập thật của bạn, thay thế lịch chưa hoàn thành hiện tại.${unmatchedNote} Xác nhận bên dưới nếu bạn đồng ý.`,
      blocks: [{
        type: "ACTION_CONFIRMATION", actionId: action.id, kind: "SAVE_GENERATED_PLAN", risk: action.risk,
        title: "Lịch tập vừa đề xuất",
        summary: { planName: "Lịch tập vừa đề xuất", daysPerWeek: weeklySchedule.length, durationWeeks: 8, goal: profile.goal, unmatchedCount: unmatched.size },
        expiresAt: action.expiresAt.toISOString(),
        note: "Xác nhận sẽ lưu đúng lịch tập này vào hệ thống, thay thế lịch chưa hoàn thành hiện tại.",
      }],
    };
  },
  // CREATE_WORKOUT_PLAN: "tạo lịch tập cho tôi" (docs/standalone-workout-workflow-design.md). Khi hàm này chạy, create-workout-plan.workflow.ts đã resolve daysPerWeek/sessionMinutes (qua resumeKnownSlots, khi một dòng workflow hỏi chúng, hoặc thẳng từ ngữ cảnh thật nếu không: xem contextProfile bên dưới, phản chiếu
  // đúng readFromContext của workflow đó nên chỉ có một nguồn sự thật cho "đã biết"). Chỉ việc sinh nằm ở đây: orchestrator không bao giờ sở hữu việc sinh/xếp hạng/ghi của miền.
  async proposeWorkoutPlan(identity: AgentIdentity, sessionId: string, resumeKnownSlots?: Record<string, unknown>): Promise<{ answer: string; blocks: AgentBlock[] }> {
    const [personalization, enterpriseContext] = await Promise.all([
      fitnessAgentDeps.profileExtractor.extract(identity.userId, identity.authorizationHeader),
      fitnessAgentDeps.tools.getUserFitnessContext(identity),
    ]);
    const profile = personalization.profile as any;
    const contextProfile = enterpriseContext.profile as any;
    const daysPerWeek = (resumeKnownSlots?.daysPerWeek as number | undefined)
      ?? (Array.isArray(contextProfile.days) && contextProfile.days.length ? contextProfile.days.length : undefined)
      ?? 3;
    const sessionMinutes = (resumeKnownSlots?.sessionMinutes as number | undefined)
      ?? (typeof contextProfile.sessionMinutes === "number" ? contextProfile.sessionMinutes : undefined)
      ?? 60;

    // Đường AI thật (2026-10-25): plan được sinh bởi cùng worker mà POST /plans/workout/generate dùng: LLM đọc pool bài tập catalog thật theo từng ngày, đã lọc thiết bị, cá nhân hoá theo profile, và trả exerciseId chuẩn được validate trước khi lưu. Việc sinh là bất đồng bộ (~1-2 phút), nên lượt này chỉ xếp hàng
    // và ghi một bản nháp GENERATING; tin nhắn dạng-poll kế tiếp biến nó thành PREVIEW (cùng vòng đời với nutrition plan). Nếu AI không khả dụng thì rơi về template cố định bên dưới, và nói rõ điều đó.
    const aiHealth = await llmService.getHealthStatus().catch(() => ({ llmAvailable: false }));
    let aiFallbackNote = "";
    if (aiHealth.llmAvailable) {
      const goalLabel = profile.goal ?? "MUSCLE_GAIN";
      const exercisesPerDay = exercisesPerDayFor(sessionMinutes);
      try {
        const queued = await queueAiWorkoutPlan(identity, sessionId, { goal: goalLabel, daysPerWeek, exercisesPerDay }, "propose");
        const draftPayload = {
          phase: "GENERATING", source: "AI", planId: queued.planId, jobId: queued.jobId,
          goal: profile.goal ?? null, sessionMinutes, daysPerWeek, exercisesPerDay,
          preferredWeekdays: agentDaysToWeekdays(contextProfile.days) ?? null,
          weeklySchedule: [] as any[], selectedWeekdays: [] as number[], exclusions: [] as string[], lastTouchedAt: new Date().toISOString(),
        };
        // Thử lại một request đã lưu (cùng operation => cùng plan) không được để lại bản nháp thứ hai cho plan đó.
        const existingDraft = await prisma.fitnessAgentAction.findFirst({
          where: { userId: identity.userId, sessionId, kind: "CREATE_WORKOUT_PLAN", status: "PENDING", expiresAt: { gt: new Date() } },
          orderBy: { createdAt: "desc" },
        });
        if ((existingDraft?.payload as { planId?: string } | null | undefined)?.planId !== queued.planId) {
          await prisma.fitnessAgentAction.create({
            data: {
              userId: identity.userId, sessionId, recommendationId: null,
              kind: "CREATE_WORKOUT_PLAN", risk: agentActionRisk("CREATE_WORKOUT_PLAN"),
              payload: draftPayload as any,
              expiresAt: new Date(Date.now() + 20 * 60000), // generation itself can take 1-2 minutes
            },
          });
        }
        return {
          answer: `Mình đang để AI đọc hồ sơ của bạn (mục tiêu, kinh nghiệm, chấn thương, thiết bị) và chọn ${exercisesPerDay} bài/buổi cho ${daysPerWeek} buổi/tuần trực tiếp từ thư viện bài tập thật. Việc này có thể mất khoảng 1-2 phút — bạn nhắn lại (ví dụ "xong chưa") để mình kiểm tra nhé.`,
          blocks: [],
        };
      } catch (err) {
        const refusal = workoutAdmissionRefusal(err);
        if (refusal) return { answer: refusal, blocks: [] };
        logger.warn({ err: (err as Error)?.message }, "[workout-plan] AI generation could not be queued — using the template draft");
        aiFallbackNote = " (AI chưa tạo được lúc này nên đây là lịch mẫu theo mục tiêu của bạn, chưa cá nhân hoá bằng AI.)";
      }
    } else {
      aiFallbackNote = " (AI đang chưa sẵn sàng nên đây là lịch mẫu theo mục tiêu của bạn, chưa cá nhân hoá bằng AI.)";
    }

    // Lịch rảnh thật hằng tuần của người dùng (đánh số của agent 1=Thứ 2..7=CN) thắng nhãn thứ cứng của engine khi khớp số ngày.
    const { weeklySchedule, selectedWeekdays, unmatchedCount, equipmentSubstitutedCount, equipmentDroppedCount, equipmentValidationUnavailable } = await generateWorkoutDraft(identity, profile, daysPerWeek, sessionMinutes, agentDaysToWeekdays(contextProfile.days));
    if (!weeklySchedule.length) {
      return { answer: "Mình chưa tạo được lịch tập phù hợp lúc này. Bạn có thể thử lại, hoặc nêu rõ hơn mục tiêu/số buổi tập.", blocks: [] };
    }
    const warnings = workoutSafetyWarnings(profile);
    if (equipmentValidationUnavailable) warnings.push(EQUIPMENT_VALIDATION_UNAVAILABLE_WARNING);
    const payload = { goal: profile.goal ?? null, sessionMinutes, weeklySchedule, selectedWeekdays, exclusions: [] as string[], lastTouchedAt: new Date().toISOString() };
    const action = await prisma.fitnessAgentAction.create({
      data: {
        userId: identity.userId, sessionId, recommendationId: null,
        kind: "CREATE_WORKOUT_PLAN", risk: agentActionRisk("CREATE_WORKOUT_PLAN"),
        payload, expiresAt: new Date(Date.now() + 15 * 60000),
      },
    });
    const unmatchedNote = unmatchedCount > 0 ? ` Lưu ý: ${unmatchedCount} bài tập không khớp được với thư viện bài tập nên đã được bỏ qua.` : "";
    const equipmentNote = equipmentDroppedCount > 0
      ? ` Có ${equipmentDroppedCount} bài tập không phù hợp với thiết bị hiện có của bạn và mình không tìm được bài thay thế nên đã bỏ qua.`
      : equipmentSubstitutedCount > 0
        ? ` Mình đã đổi ${equipmentSubstitutedCount} bài tập sang phiên bản phù hợp với thiết bị bạn có.`
        : "";
    return {
      answer: `Đây là lịch tập mình đề xuất (${weeklySchedule.length} buổi/tuần, khoảng ${sessionMinutes} phút/buổi).${aiFallbackNote}${unmatchedNote}${equipmentNote} Bạn có thể yêu cầu chỉnh sửa (ví dụ đổi bài, đổi thời lượng) hoặc xác nhận để lưu.`,
      blocks: [buildWorkoutPlanPreviewBlock(action.id, action.risk, action.expiresAt, payload, warnings)],
    };
  },
  /**
   * Vòng sửa CREATE_WORKOUT_PLAN: tin nhắn tự do khi bản xem trước CREATE_WORKOUT_PLAN vẫn đang PENDING cho session này. Chỉ sửa BẢN NHÁP (payload của chính action); không có lần ghi WorkoutProgram/WorkoutSchedule nào cho tới khi luồng confirm/execute() có sẵn chạy, hoàn toàn không đổi.
   * Mỗi nhánh bên dưới hoặc sinh lại qua generateWorkoutDraft (resolve ID chuẩn + cắt độ dài buổi chạy lại) hoặc sửa exerciseId đã resolve qua dịch vụ thay thế thật: một TÊN bài thô không bao giờ quay lại payload. Trả null (không phải lỗi) khi tin nhắn không phải yêu cầu sửa nhận diện được, để tryTurn rơi xuống dispatch thường.
   */
  async tryReviseWorkoutPlanDraft(question: string, identity: AgentIdentity, sessionId: string, given?: { id: string; risk: string; expiresAt: Date; payload: unknown }): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    const trimmed = question.trim();
    if (!trimmed) return null;
    const action = given ?? await prisma.fitnessAgentAction.findFirst({
      where: { userId: identity.userId, sessionId, kind: "CREATE_WORKOUT_PLAN", status: "PENDING", expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    if (!action) return null;
    const payload = action.payload as {
      goal: string | null; sessionMinutes: number; weeklySchedule: any[]; selectedWeekdays?: number[]; exclusions?: string[];
      // Temporary, draft-scoped body-part avoidance ("đau chân"). It lives and dies with this draft: never written to the
      // user's profile, re-applied when the draft is regenerated, lifted by "hết đau chân".
      bodyPartExclusions?: BodyPartExclusion[];
      // The agent asked "bỏ các buổi chỉ có bài chân?" and waits for a short yes/no; cleared by any other revision.
      pendingBodyPartDecision?: PendingBodyPartDecision;
      // Bản nháp do AI sinh (xem proposeWorkoutPlan): GENERATING cho tới khi dòng Plan của worker COMPLETED, rồi PREVIEW.
      phase?: "GENERATING" | "PREVIEW" | "FAILED"; source?: "AI"; planId?: string; jobId?: string;
      daysPerWeek?: number; exercisesPerDay?: number; preferredWeekdays?: number[] | null;
    };
    const exclusions = payload.exclusions ?? [];
    const bodyPartExclusions = payload.bodyPartExclusions ?? [];
    const s = normalizeAgentText(trimmed);
    const personalization = await fitnessAgentDeps.profileExtractor.extract(identity.userId, identity.authorizationHeader);
    const profile = personalization.profile as any;
    const warnings = workoutSafetyWarnings(profile);

    // Vòng đời sinh bằng AI
    if (payload.phase === "FAILED") return null;
    if (payload.phase === "GENERATING") {
      // Chỉ poll với tin nhắn dạng-poll: bản nháp GENERATING không bao giờ được nuốt một lượt không liên quan.
      if (!/\b(xong|chua|san sang|the nao|ket qua|dau roi|kiem tra|lich tap|ke hoach)\b/.test(s)) return null;
      const plan = payload.planId ? await conversationRepository.findPlanById(payload.planId) : null;
      if (!plan) return { answer: "Mình không tìm thấy lịch tập vừa tạo — bạn thử nhờ mình tạo lại nhé.", blocks: [] };
      if (plan.status === PlanStatus.FAILED) {
        await prisma.fitnessAgentAction.update({ where: { id: action.id }, data: { payload: { ...payload, phase: "FAILED" } as any, status: "CANCELLED" } });
        return { answer: `AI chưa tạo được lịch tập lúc này${withReason(plan.failReason)}. Bạn có thể nhờ mình tạo lại.`, blocks: [] };
      }
      if (plan.status !== PlanStatus.COMPLETED) {
        return { answer: "AI vẫn đang tạo lịch tập — bạn đợi thêm khoảng 1 phút rồi nhắn lại nhé.", blocks: [] };
      }
      const { days, discarded } = convertAiPlanToDraft(plan.plan);
      if (!days.length) {
        await prisma.fitnessAgentAction.update({ where: { id: action.id }, data: { payload: { ...payload, phase: "FAILED" } as any, status: "CANCELLED" } });
        return { answer: "AI trả về lịch tập không có bài tập hợp lệ nên mình không hiển thị. Bạn nhờ mình tạo lại nhé.", blocks: [] };
      }
      const selected = resolveSelectedWeekdays(days, payload.preferredWeekdays ?? undefined);
      const labelled = applyWeekdayLabels(days, selected);
      const expiresAt = new Date(Date.now() + 15 * 60000);
      const previewPayload = { ...payload, phase: "PREVIEW", weeklySchedule: labelled, selectedWeekdays: selected, lastTouchedAt: new Date().toISOString() };
      await prisma.fitnessAgentAction.update({ where: { id: action.id }, data: { payload: previewPayload as any, expiresAt } });
      const dropNote = discarded > 0 ? ` (${discarded} bài không có mã bài tập hợp lệ đã được loại bỏ)` : "";
      return {
        answer: `Lịch tập do AI tạo đã sẵn sàng (${labelled.length} buổi/tuần, khoảng ${payload.sessionMinutes} phút/buổi), mọi bài đều lấy trực tiếp từ thư viện bài tập thật nên lưu vào lịch tập được.${dropNote} Bạn có thể yêu cầu chỉnh sửa hoặc xác nhận để lưu.`,
        blocks: [buildWorkoutPlanPreviewBlock(action.id, action.risk, expiresAt, previewPayload as any, warnings)],
      };
    }

    const respond = async (
      weeklySchedule: any[], sessionMinutes: number, note: string,
      extra: { selectedWeekdays?: number[]; exclusions?: string[]; bodyPartExclusions?: BodyPartExclusion[]; pendingBodyPartDecision?: PendingBodyPartDecision } = {},
    ): Promise<{ answer: string; blocks: AgentBlock[] }> => {
      const expiresAt = new Date(Date.now() + 15 * 60000);
      const newPayload = {
        ...payload, sessionMinutes, weeklySchedule,
        selectedWeekdays: extra.selectedWeekdays ?? payload.selectedWeekdays,
        exclusions: extra.exclusions ?? exclusions,
        bodyPartExclusions: extra.bodyPartExclusions ?? bodyPartExclusions,
        // Câu hỏi đang chờ không bao giờ sống qua lần sửa kế tiếp.
        pendingBodyPartDecision: extra.pendingBodyPartDecision,
        lastTouchedAt: new Date().toISOString(),
      };
      await prisma.fitnessAgentAction.update({ where: { id: action.id }, data: { payload: newPayload, expiresAt } });
      return { answer: note, blocks: [buildWorkoutPlanPreviewBlock(action.id, action.risk, expiresAt, newPayload, warnings)] };
    };
    const keepDraft = (answer: string) => ({ answer, blocks: [buildWorkoutPlanPreviewBlock(action.id, action.risk, action.expiresAt, payload, warnings)] });
    // Bản nháp do AI sinh không thể được định hình lại bằng template cố định (nó sẽ lặng lẽ thay lựa chọn của AI), nên một lần sửa đổi HÌNH DẠNG plan (nhiều bài hơn mỗi buổi, số buổi khác) yêu cầu AI sinh lại; bản nháp quay về GENERATING và tin nhắn dạng-poll kế tiếp biến nó thành PREVIEW mới.
    const aiRequeue = async (next: { daysPerWeek: number; exercisesPerDay: number; preferredWeekdays?: number[] | null }, lead: string) => {
      try {
        const queued = await queueAiWorkoutPlan(identity, sessionId, { goal: payload.goal ?? "MUSCLE_GAIN", daysPerWeek: next.daysPerWeek, exercisesPerDay: next.exercisesPerDay }, "revise", action.id);
        const expiresAt = new Date(Date.now() + 20 * 60000);
        await prisma.fitnessAgentAction.update({
          where: { id: action.id },
          data: {
            payload: {
              ...payload, phase: "GENERATING", planId: queued.planId, jobId: queued.jobId,
              daysPerWeek: next.daysPerWeek, exercisesPerDay: next.exercisesPerDay,
              preferredWeekdays: next.preferredWeekdays ?? payload.preferredWeekdays ?? null,
              weeklySchedule: [], selectedWeekdays: [], lastTouchedAt: new Date().toISOString(),
            } as any,
            expiresAt,
          },
        });
        return { answer: `${lead} Mình đã nhờ AI tạo lại lịch tập theo yêu cầu này (${next.daysPerWeek} buổi/tuần, ${next.exercisesPerDay} bài/buổi). Việc này mất khoảng 1-2 phút — bạn nhắn lại (ví dụ "xong chưa") để mình kiểm tra nhé.`, blocks: [] as AgentBlock[] };
      } catch (err) {
        const refusal = workoutAdmissionRefusal(err);
        if (!refusal) logger.warn({ err: (err as Error)?.message }, "[workout-plan] AI regeneration could not be queued");
        return keepDraft(`${refusal ?? "Mình chưa nhờ AI tạo lại lịch được lúc này"} Mình giữ nguyên lịch hiện tại.`);
      }
    };
    const loadMuscleProfiles = async (schedule: any[]): Promise<Map<string, MuscleProfile> | null> => {
      try {
        const ids = schedule.flatMap((d: any) => (Array.isArray(d.exercises) ? d.exercises : []).map((e: any) => String(e.exerciseId)));
        const rows = await fitnessAgentDeps.tools.getExerciseMuscleProfiles(identity, ids);
        return new Map(rows.map((r) => [r.id, r]));
      } catch (err) {
        logger.warn({ err: (err as Error).message }, "[workout-draft] muscle profiles unavailable");
        return null;
      }
    };
    const regenerate = async (count: number, preferred?: number[]) => {
      const draft = await generateWorkoutDraft(identity, profile, count, payload.sessionMinutes, preferred);
      if (!draft.weeklySchedule.length || (!exclusions.length && !bodyPartExclusions.length)) return draft;
      let current = draft;
      if (exclusions.length) {
        // Áp lại mọi loại trừ đã nêu trong vòng đời của bản nháp này.
        const filtered = await substituteMatchingExercises(identity, draft.weeklySchedule, exclusions, exclusions);
        const days = applyWeekdayLabels(filtered.weeklySchedule, draft.selectedWeekdays.slice(0, filtered.weeklySchedule.length));
        current = { ...draft, weeklySchedule: days, selectedWeekdays: draft.selectedWeekdays.slice(0, days.length) };
      }
      // Việc tránh một bộ phận cơ thể ("đau chân") sống sót qua việc sinh lại. Nếu không có dữ liệu cơ thì bản nháp sinh lại KHÔNG được trả về (một bản chưa lọc sẽ lặng lẽ đưa lại các bài cần tránh): lịch rỗng là kết quả "không sinh lại được" có sẵn mà mọi nơi gọi đã xử lý.
      for (const be of bodyPartExclusions) {
        const profiles = await loadMuscleProfiles(current.weeklySchedule);
        if (!profiles) return { ...current, weeklySchedule: [], selectedWeekdays: [] };
        const plan = planBodyPartRemoval(current.weeklySchedule, profiles, be.key);
        const weekdays = plan.keptIndexes.map((i) => current.selectedWeekdays[i]);
        current = { ...current, weeklySchedule: applyWeekdayLabels(plan.keptSchedule, weekdays), selectedWeekdays: weekdays };
      }
      return current;
    };
    const applyBodyPartRemoval = (key: BodyPartKey, part: string, reason: "PAIN" | "PREFERENCE", plan: ReturnType<typeof planBodyPartRemoval>) => {
      const nextExclusions: BodyPartExclusion[] = [...bodyPartExclusions.filter((x) => x.key !== key), { key, part, reason, since: new Date().toISOString() }];
      const currentWeekdays = payload.selectedWeekdays && payload.selectedWeekdays.length === payload.weeklySchedule.length ? payload.selectedWeekdays : undefined;
      const weekdays = currentWeekdays ? plan.keptIndexes.map((i) => currentWeekdays[i]) : undefined;
      const days = weekdays ? applyWeekdayLabels(plan.keptSchedule, weekdays) : plan.keptSchedule;
      const shown = plan.removed.slice(0, 6).map((r) => r.name).join(", ") + (plan.removed.length > 6 ? ", …" : "");
      const parts = [`Mình đã bỏ ${plan.removed.length} bài có tác động tới ${part} (${shown}).`];
      if (plan.emptiedDays.length) parts.push(`${plan.emptiedDays.length} buổi chỉ gồm bài ${part} (${plan.emptiedDays.map((d) => String(d).replace(/\s*\(.*\)/, "")).join(", ")}) cũng được bỏ, nên lịch còn ${days.length} buổi/tuần${weekdays ? ` (${[...weekdays].map(weekdayLabel).join(", ")})` : ""}.`);
      else parts.push(`Vẫn giữ ${days.length} buổi/tuần.`);
      if (plan.unknown.length) parts.push(`Còn ${plan.unknown.length} bài mình chưa tra được nhóm cơ nên giữ nguyên — bạn kiểm tra giúp.`);
      parts.push(`Mình sẽ tránh ${part} trong các lần chỉnh hoặc tạo lại lịch này (loại cả bài chỉ tác động phụ lên ${part}).${reason === "PAIN" ? " Nếu đau kéo dài, hãy hỏi PT hoặc bác sĩ." : ""}`);
      return respond(days, payload.sessionMinutes, parts.join(" "), { bodyPartExclusions: nextExclusions, ...(weekdays ? { selectedWeekdays: weekdays } : {}) });
    };

    // The agent's own open question about a body-part removal ("bỏ các buổi chỉ có bài chân?") — only a short, explicit yes/no
    // counts as the answer; every other revision (handled by respond()) closes the question.
    if (payload.pendingBodyPartDecision) {
      const pending = payload.pendingBodyPartDecision;
      const answer = parseBodyPartDecisionAnswer(s);
      if (answer === "NO") {
        return respond(payload.weeklySchedule, payload.sessionMinutes, `Ok, mình giữ nguyên lịch.${pending.reason === "PAIN" ? ` Lưu ý bạn đang đau ${pending.part}: đừng lưu lịch này nếu chưa bỏ các bài tác động lên ${pending.part}, và hỏi PT hoặc bác sĩ nếu đau kéo dài.` : ""}`);
      }
      if (answer === "YES") {
        const profiles = await loadMuscleProfiles(payload.weeklySchedule);
        if (!profiles) return keepDraft(`Mình chưa kiểm tra được nhóm cơ của các bài lúc này nên chưa thay đổi gì. Bạn thử lại sau ít phút nhé.`);
        const plan = planBodyPartRemoval(payload.weeklySchedule, profiles, pending.key);
        if (plan.keptSchedule.length === 0) return respond(payload.weeklySchedule, payload.sessionMinutes, `Toàn bộ lịch hiện tại đều tác động lên ${pending.part} nên mình chưa bỏ được. Bạn có thể nhờ mình tạo lại lịch khác.`);
        return applyBodyPartRemoval(pending.key, pending.part, pending.reason, plan);
      }
    }
    // "Hết đau chân rồi" — lifts the temporary avoidance; removed exercises do not come back on their own.
    const lifted = detectBodyPartClear(trimmed, s);
    if (lifted && bodyPartExclusions.some((x) => x.key === lifted.key)) {
      return respond(payload.weeklySchedule, payload.sessionMinutes,
        `Ok, mình không tránh ${lifted.part} nữa trong các lần chỉnh sau. Các bài đã bỏ trước đó không tự quay lại; nếu muốn lịch có lại bài ${lifted.part}, bạn nhờ mình tạo lại lịch nhé.`,
        { bodyPartExclusions: bodyPartExclusions.filter((x) => x.key !== lifted.key) });
    }

    // "Thêm superset." — honestly unsupported; checked first so it's never
    // silently swallowed by a looser pattern below.
    if (/\bsuperset\b/.test(s)) {
      return {
        answer: "Mình chưa hỗ trợ thêm superset vào lịch tập qua chat. Bạn có thể yêu cầu đổi bài, đổi số buổi/thời lượng, hoặc lưu lịch này rồi chỉnh trực tiếp trong trang Tập luyện.",
        blocks: [buildWorkoutPlanPreviewBlock(action.id, action.risk, action.expiresAt, payload, warnings)],
      };
    }

    // Chỉ qua khi có từ đơn vị tường minh trước khi gọi các parser bên dưới: mẫu chữ số trần của parseSessionsPerWeek sẽ đọc nhầm "45" trong "Buổi tập ngắn xuống 45 phút." là số ngày.
    // Lỗi thật 2026-10-23: "p" là cách viết tắt phổ biến của "phút" trong chat tiếng Việt ("120p"), nhưng nó là chữ ASCII ngay sát chữ số (cả hai đều \w nên \b không bao giờ rơi giữa chúng): \b(phut|gio|tieng)\b một mình không bao giờ khớp, nên "tăng lên 120p" lặng lẽ rơi qua cả vòng sửa này xuống chat chung,
    // rồi bịa ra một lịch mới, không được lưu, một phần bịa thay vì thực sự đổi cỡ bản nháp (đã xác nhận trực tiếp). Chỉ khớp một chữ số NGAY SAU là "p" đứng riêng (không bao giờ trong từ dài hơn như "tập"/"đẹp", không có \b trước "p").
    const mentionsMinutesUnit = /\b(phut|gio|tieng)\b/.test(s) || /\d\s?p\b/.test(s);
    const mentionsDaysUnit = /\b(buoi|ngay)\b/.test(s) && !mentionsMinutesUnit;
    const requestedExercisesPerSession = parseExercisesPerSessionRevision(s);
    const requestedExerciseWeekday = parseRevisionWeekday(s);

    // Exercises-per-session change — "nâng lên 8 bài tập cho 1 ngày".
    // This is a draft-shaping request, not a knowledge question. Handle it
    // deterministically so a pending workout draft never falls through into
    // slow general QA just because the user said "ngày/buổi".
    if (requestedExercisesPerSession !== null) {
      if (requestedExercisesPerSession > 12) {
        return {
          answer: "Mình chưa đổi lịch vì số bài mỗi buổi quá cao để xếp an toàn. Bạn thử mức thực tế hơn, ví dụ 5-8 bài/buổi, hoặc tăng thời lượng buổi tập trước nhé.",
          blocks: [buildWorkoutPlanPreviewBlock(action.id, action.risk, action.expiresAt, payload, warnings)],
        };
      }

      const maxByDuration = Math.max(3, Math.floor(payload.sessionMinutes / MINUTES_PER_EXERCISE_ESTIMATE));
      const targetLabel = requestedExerciseWeekday !== null ? `${weekdayLabel(requestedExerciseWeekday)} ` : "";
      if (requestedExercisesPerSession > maxByDuration) {
        const neededMinutes = requestedExercisesPerSession * MINUTES_PER_EXERCISE_ESTIMATE;
        return {
          answer: `Với ${payload.sessionMinutes} phút/buổi, ${targetLabel}mình chỉ xếp an toàn khoảng ${maxByDuration} bài/buổi. ${requestedExercisesPerSession} bài/buổi sẽ cần khoảng ${neededMinutes} phút. Mình chưa thay đổi lịch; nếu muốn, hãy nhắn "tăng buổi lên ${neededMinutes} phút" nhé.`,
          blocks: [buildWorkoutPlanPreviewBlock(action.id, action.risk, action.expiresAt, payload, warnings)],
        };
      }

      if (payload.source === "AI" && requestedExerciseWeekday === null) {
        const fewest = Math.min(...payload.weeklySchedule.map((d: any) => (Array.isArray(d?.exercises) ? d.exercises.length : 0)));
        if (requestedExercisesPerSession > fewest) {
          return aiRequeue({ daysPerWeek: payload.weeklySchedule.length, exercisesPerDay: requestedExercisesPerSession }, `Mình sẽ nâng lên ${requestedExercisesPerSession} bài/buổi.`);
        }
      }

      const targetIndexes = requestedExerciseWeekday === null
        ? payload.weeklySchedule.map((_day: any, i: number) => i)
        : payload.weeklySchedule
          .map((day: any, i: number) => ({ i, weekday: payload.selectedWeekdays?.[i] ?? parseLabelWeekday(String(day.day)) }))
          .filter((item: { i: number; weekday: number | null }) => item.weekday === requestedExerciseWeekday)
          .map((item: { i: number }) => item.i);
      if (!targetIndexes.length) {
        return {
          answer: `Mình chưa thấy ${targetLabel.trim()} trong bản nháp hiện tại nên chưa đổi số bài. Bạn có thể yêu cầu đổi ngày tập trước, ví dụ "chuyển sang thứ 7".`,
          blocks: [buildWorkoutPlanPreviewBlock(action.id, action.risk, action.expiresAt, payload, warnings)],
        };
      }

      const counts = targetIndexes.map((i: number) => {
        const day = payload.weeklySchedule[i];
        return Array.isArray(day?.exercises) ? day.exercises.length : 0;
      });
      const minCount = counts.length ? Math.min(...counts) : 0;
      const maxCount = counts.length ? Math.max(...counts) : 0;
      if (maxCount <= requestedExercisesPerSession && minCount < requestedExercisesPerSession) {
        const targetPhrase = targetLabel ? `cho ${targetLabel}` : "trong draft hiện tại";
        return {
          answer: `Mình chưa thể tự thêm đủ ${requestedExercisesPerSession} bài/buổi ${targetPhrase} vì có buổi chỉ đang có ${minCount} bài đã khớp thư viện. Mình chưa thay đổi lịch; bạn có thể tăng thời lượng hoặc yêu cầu tạo lại lịch với thiết bị rõ hơn.`,
          blocks: [buildWorkoutPlanPreviewBlock(action.id, action.risk, action.expiresAt, payload, warnings)],
        };
      }

      const targetSet = new Set(targetIndexes);
      const adjusted = payload.weeklySchedule.map((day: any, dayIndex: number) => {
        if (!targetSet.has(dayIndex)) return day;
        return {
          ...day,
          exercises: Array.isArray(day.exercises)
            ? day.exercises.slice(0, requestedExercisesPerSession).map((e: any, i: number) => ({ ...e, order: i + 1 }))
            : [],
        };
      });
      return respond(adjusted, payload.sessionMinutes, `Mình đã chỉnh ${targetLabel || "mỗi buổi "}còn tối đa ${requestedExercisesPerSession} bài tập.`);
    }

    // Yêu cầu một buổi: "Đổi buổi thứ 6 sang thứ 7" (MOVE) và "Thay buổi thứ 7 thành tập chân" (REPLACE trọng tâm). Chúng nêu thứ trong tuần nhưng KHÔNG phải chọn ngày tập: để nhánh bên dưới đọc chúng như vậy đã biến bản nháp 4 buổi thành 2 (move) hoặc 1 (replace).
    // Move chỉ đổi đúng thứ của một buổi; mọi buổi khác, số buổi, các bài và loại trừ giữ nguyên.
    const sessionRequest = parseWorkoutSessionRequest(s);
    if (sessionRequest) {
      const current = payload.selectedWeekdays && payload.selectedWeekdays.length === payload.weeklySchedule.length
        ? payload.selectedWeekdays
        : resolveSelectedWeekdays(payload.weeklySchedule);
      const listDays = (ws: number[]) => [...ws].sort((a, b) => weekOrder(a) - weekOrder(b)).map(weekdayLabel).join(", ");
      const idx = current.indexOf(sessionRequest.from);
      if (idx < 0) {
        return keepDraft(`Mình chưa thấy buổi ${weekdayLabel(sessionRequest.from)} trong lịch hiện tại (đang tập: ${listDays(current)}) nên chưa đổi gì. Bạn nói lại ngày cần đổi giúp mình nhé.`);
      }
      if (sessionRequest.kind === "REPLACE_SESSION_FOCUS") {
        return keepDraft(`Mình chưa đổi được nội dung của riêng buổi ${weekdayLabel(sessionRequest.from)} thành "${sessionRequest.focus}" (cũng như giờ giấc hay mức độ nặng nhẹ của từng buổi) và đã giữ nguyên lịch (${payload.weeklySchedule.length} buổi/tuần: ${listDays(current)}). Bạn có thể đổi từng bài cụ thể (ví dụ "đổi squat"), đổi ngày tập, hoặc nhờ mình tạo lại lịch.`);
      }
      if (sessionRequest.from === sessionRequest.to) {
        return keepDraft(`Buổi ${weekdayLabel(sessionRequest.from)} vốn đã ở ngày đó nên mình giữ nguyên lịch.`);
      }
      if (current.includes(sessionRequest.to)) {
        const free = [1, 2, 3, 4, 5, 6, 0].filter((w) => !current.includes(w));
        return keepDraft(`Bạn đã có buổi vào ${weekdayLabel(sessionRequest.to)} nên mình chưa dời buổi ${weekdayLabel(sessionRequest.from)} sang đó (chưa gộp hay hoán đổi). Các ngày còn trống: ${free.map(weekdayLabel).join(", ")}. Mình giữ nguyên lịch.`);
      }
      const nextWeekdays = current.map((w, i) => (i === idx ? sessionRequest.to : w));
      const order = nextWeekdays.map((_w, i) => i).sort((a, b) => weekOrder(nextWeekdays[a]) - weekOrder(nextWeekdays[b]));
      const orderedWeekdays = order.map((i) => nextWeekdays[i]);
      const orderedDays = order.map((i) => payload.weeklySchedule[i]);
      return respond(
        applyWeekdayLabels(orderedDays, orderedWeekdays), payload.sessionMinutes,
        `Mình đã dời buổi ${weekdayLabel(sessionRequest.from)} sang ${weekdayLabel(sessionRequest.to)}; vẫn ${orderedDays.length} buổi/tuần (${listDays(orderedWeekdays)}), các buổi và bài tập khác giữ nguyên.`,
        { selectedWeekdays: orderedWeekdays },
      );
    }

    // Đổi các thứ tập: "Tôi tập được thứ 3, 5, 7." Mẫu thứ đã xem lại được giữ nguyên tới tận payload import (M7), không bao giờ rút xuống thành một con số trần.
    if (/\b(?:thu\s*[2-7]|t[2-7]|chu nhat|cn)\b/.test(s) && !mentionsMinutesUnit) {
      const daysParsed = parseTrainingDays(trimmed);
      // UNAVAILABILITY ("Thứ 4 tôi bận", "không tập được thứ 3", "trừ thứ 5", "nghỉ chủ nhật") names the days to AVOID,
      // it is NOT a selection of those days. Found by the full chat verification: "Thứ 4 tôi bận." used to shrink a
      // 4-day plan into a single Wednesday session. Keep the same number of sessions, moved off the busy day(s).
      const unavailable = /\b(ban|khong (?:the |duoc )?(?:tap|ranh|di|den)|khong tap duoc|nghi|tru|off|busy|except)\b/.test(s);
      if (unavailable && daysParsed.ok) {
        const busy = new Set(agentDaysToWeekdays(daysParsed.value) ?? []);
        const need = payload.weeklySchedule.length;
        const keep = (payload.selectedWeekdays ?? []).filter((w) => !busy.has(w));
        const pool = [1, 2, 3, 4, 5, 6, 0].filter((w) => !busy.has(w) && !keep.includes(w));
        const weekdays = [...keep, ...pool.slice(0, Math.max(0, need - keep.length))].sort((a, b) => weekOrder(a) - weekOrder(b));
        if (weekdays.length === need && need >= 1) {
          const relabeled = applyWeekdayLabels(payload.weeklySchedule, weekdays);
          return respond(relabeled, payload.sessionMinutes, `Mình đã tránh ${[...busy].sort((a, b) => weekOrder(a) - weekOrder(b)).map(weekdayLabel).join(", ")} và chuyển lịch sang: ${weekdays.map(weekdayLabel).join(", ")} (vẫn ${need} buổi/tuần).`, { selectedWeekdays: weekdays });
        }
        return { answer: "Mình chưa xếp lại được lịch để tránh các ngày bạn bận. Bạn cho mình biết các ngày bạn tập được (ví dụ \"Tôi tập được thứ 2, 4, 6\") nhé.", blocks: [buildWorkoutPlanPreviewBlock(action.id, action.risk, action.expiresAt, payload, warnings)] };
      }
      if (daysParsed.ok) {
        const weekdays = [...new Set(agentDaysToWeekdays(daysParsed.value) ?? [])].sort((a, b) => weekOrder(a) - weekOrder(b));
        if (weekdays.length >= 1 && weekdays.length <= 7) {
          if (weekdays.length === payload.weeklySchedule.length) {
            const relabeled = applyWeekdayLabels(payload.weeklySchedule, weekdays);
            return respond(relabeled, payload.sessionMinutes, `Mình đã đổi lịch tập sang các ngày: ${weekdays.map(weekdayLabel).join(", ")}.`, { selectedWeekdays: weekdays });
          }
          if (payload.source === "AI") {
            return aiRequeue(
              { daysPerWeek: weekdays.length, exercisesPerDay: payload.exercisesPerDay ?? exercisesPerDayFor(payload.sessionMinutes), preferredWeekdays: weekdays },
              `Mình sẽ đổi sang ${weekdays.length} buổi/tuần vào: ${weekdays.map(weekdayLabel).join(", ")}.`,
            );
          }
          const draft = await regenerate(weekdays.length, weekdays);
          if (draft.weeklySchedule.length === weekdays.length) {
            return respond(draft.weeklySchedule, payload.sessionMinutes, `Mình đã đổi lịch tập sang ${weekdays.length} buổi/tuần vào: ${weekdays.map(weekdayLabel).join(", ")}.`, { selectedWeekdays: draft.selectedWeekdays });
          }
          if (bodyPartExclusions.length) {
            // Bộ phận cơ thể cần tránh sẽ để lại ít buổi hơn yêu cầu (hoặc không có dữ liệu cơ): giữ nguyên bản nháp.
            return keepDraft(`Mình chưa xếp được ${weekdays.length} buổi/tuần vào các ngày đó mà vẫn tránh ${bodyPartExclusions.map((b) => b.part).join(", ")} (lịch tạo lại chỉ còn ${draft.weeklySchedule.length} buổi). Mình giữ nguyên lịch; bạn có thể chọn ít buổi hơn, hoặc nói "hết đau ${bodyPartExclusions[0].part}" nếu không cần tránh nữa.`);
          }
          // Việc sinh lại cho ra ít buổi hơn số ngày đã chọn (ví dụ không đọc được catalog bài tập): nói rõ và giữ bản nháp, thay vì để một yêu cầu thứ rõ ràng rơi xuống chat chung.
          return keepDraft(`Mình chưa tạo lại được lịch ${weekdays.length} buổi/tuần vào ${weekdays.map(weekdayLabel).join(", ")} lúc này (không lấy đủ bài tập từ danh mục). Mình giữ nguyên lịch hiện tại; bạn thử lại sau ít phút nhé.`);
        }
      }
    }

    // Đổi độ dài buổi: "Buổi tập ngắn xuống 45 phút." Chỉ cắt lại (cấu trúc ngày không phụ thuộc thời lượng), cùng phép cắt dùng lúc đề xuất.
    if (mentionsMinutesUnit) {
      const minutesResult = parseMinutes(trimmed);
      if (minutesResult.ok) {
        const retrimmed = payload.weeklySchedule.map((day: any) => trimDayForSessionMinutes(day, minutesResult.value));
        return respond(retrimmed, minutesResult.value, `Mình đã rút gọn buổi tập xuống khoảng ${minutesResult.value} phút.`);
      }
    }

    // Đổi số ngày: sinh lại, vì cấu trúc ngày thật sự phụ thuộc số ngày (khác trường hợp số phút ở trên, chỉ cắt độ dài sẽ không đúng ở đây).
    if (mentionsDaysUnit) {
      const daysResult = parseSessionsPerWeek(trimmed);
      if (daysResult.ok) {
        if (payload.source === "AI") {
          return aiRequeue(
            { daysPerWeek: daysResult.value, exercisesPerDay: payload.exercisesPerDay ?? exercisesPerDayFor(payload.sessionMinutes) },
            `Mình sẽ đổi sang ${daysResult.value} buổi/tuần.`,
          );
        }
        const { weeklySchedule, selectedWeekdays, unmatchedCount, equipmentSubstitutedCount, equipmentDroppedCount, equipmentValidationUnavailable } = await regenerate(daysResult.value);
        if (!weeklySchedule.length) {
          return { answer: "Mình chưa tạo lại được lịch tập với số buổi này. Bạn có thể thử số buổi khác.", blocks: [buildWorkoutPlanPreviewBlock(action.id, action.risk, action.expiresAt, payload, warnings)] };
        }
        if (equipmentValidationUnavailable) warnings.push(EQUIPMENT_VALIDATION_UNAVAILABLE_WARNING);
        const unmatchedNote = unmatchedCount > 0 ? ` (${unmatchedCount} bài tập không khớp thư viện đã được bỏ qua)` : "";
        const equipmentNote = equipmentDroppedCount > 0
          ? ` (${equipmentDroppedCount} bài không phù hợp thiết bị đã được bỏ qua)`
          : equipmentSubstitutedCount > 0
            ? ` (đã đổi ${equipmentSubstitutedCount} bài theo thiết bị bạn có)`
            : "";
        return respond(weeklySchedule, payload.sessionMinutes, `Mình đã đổi lịch tập sang ${weeklySchedule.length} buổi/tuần (${selectedWeekdays.map(weekdayLabel).join(", ")})${unmatchedNote}${equipmentNote}.`, { selectedWeekdays });
      }
    }

    // Giảm cường độ một ngày: "Ngày chân nhẹ hơn." Dùng lại cách khớp từ khoá nhóm cơ tiếng Việt của intentRouter (không bao giờ một bản đồ từ khoá cạnh tranh thứ hai) để tìm NGÀY nào, rồi chỉ giảm số set (không bao giờ reps/nghỉ: chỉnh thô hơn, an toàn hơn) của các bài trong ngày đó.
    if (/\b(nhe hon|nhe di|giam nhe|giam cuong do|it hon)\b/.test(s)) {
      // Đưa vào đây `s` (đã bỏ dấu), không phải tin nhắn thô: inferMuscleGroup của intentRouter chỉ .toLowerCase() đầu vào mà không bỏ dấu, nên "chân" thô không bao giờ khớp nhánh ASCII "chan". Các pattern KHÁC của nó (ví dụ lớp ký tự `l[iị]ch t[aậ]p` của regex định tuyến) cũng nhận nhánh ASCII thuần, nên đầu vào đã chuẩn hoá an toàn ở đây.
      const muscleHint = intentRouter.route(s, profile).muscleGroupHint;
      const dayRe = muscleHint ? MUSCLE_GROUP_DAY_RE[muscleHint] : undefined;
      if (dayRe) {
        let matched = false;
        const lightened = payload.weeklySchedule.map((day: any) => {
          if (!dayRe.test(normalizeAgentText(`${day.day} ${day.goal}`))) return day;
          matched = true;
          return { ...day, exercises: day.exercises.map((e: any) => ({ ...e, sets: Math.max(2, e.sets - 1) })) };
        });
        if (matched) {
          const retrimmed = lightened.map((day: any) => trimDayForSessionMinutes(day, payload.sessionMinutes));
          return respond(retrimmed, payload.sessionMinutes, "Mình đã giảm nhẹ số hiệp (sets) cho ngày bạn vừa nhắc tới.");
        }
      }
      return {
        answer: "Mình chưa xác định được ngày nào bạn muốn giảm nhẹ — bạn có thể nói rõ nhóm cơ (ví dụ \"ngày chân\", \"ngày ngực\") không?",
        blocks: [buildWorkoutPlanPreviewBlock(action.id, action.risk, action.expiresAt, payload, warnings)],
      };
    }

    // "Cho phương án khác." — broad, best-effort resubstitution.
    if (/\b(phuong an khac|cach khac|option khac|mau khac)\b/.test(s)) {
      const revised = await substituteAllExercises(identity, payload.weeklySchedule, exclusions);
      if (!revised.changedCount) {
        return { answer: "Mình chưa tìm được phương án thay thế nào khác cho lịch tập hiện tại.", blocks: [buildWorkoutPlanPreviewBlock(action.id, action.risk, action.expiresAt, payload, warnings)] };
      }
      return respond(revised.weeklySchedule, payload.sessionMinutes, `Mình đã đổi ${revised.changedCount} bài tập sang phương án khác.`);
    }

    // Named-exercise exclusion/swap — "Đổi squat.", "Tôi không muốn
    // deadlift.", "Tôi không có máy cable."
    // Pain/injury or "drop a body part" ("Tôi bị đau chân, bỏ bài tập chân"): decided from the CATALOG's muscle data of the draft's
    // own exercises (never from the sentence, never from a model), not treated as an exercise NAME. An explicit removal is
    // applied when it leaves every session non-empty; if sessions would vanish, or the user only mentioned pain, the agent asks
    // first (the plan keeps the session count unless the user agrees). Muscle data unavailable => nothing changes, said plainly.
    const bodyPart = detectBodyPartConstraint(trimmed, s);
    if (bodyPart) {
      const reason: "PAIN" | "PREFERENCE" = bodyPart.pain ? "PAIN" : "PREFERENCE";
      const profiles = await loadMuscleProfiles(payload.weeklySchedule);
      if (!profiles) {
        return keepDraft(`Mình chưa kiểm tra được nhóm cơ của các bài lúc này nên chưa thay đổi gì — và mình không khẳng định lịch này an toàn cho ${bodyPart.part} của bạn. Bạn thử lại sau ít phút, hoặc nêu tên bài cần bỏ (ví dụ "bỏ squat").`);
      }
      const plan = planBodyPartRemoval(payload.weeklySchedule, profiles, bodyPart.key);
      if (plan.removed.length === 0) {
        const unknownNote = plan.unknown.length ? ` (còn ${plan.unknown.length} bài mình chưa tra được nhóm cơ, bạn kiểm tra giúp)` : "";
        return respond(payload.weeklySchedule, payload.sessionMinutes,
          `Mình đã kiểm tra: hiện không có bài nào trong lịch tác động lên ${bodyPart.part}${unknownNote}. Mình ghi nhận và sẽ tránh ${bodyPart.part} khi bạn chỉnh hoặc tạo lại lịch này.`,
          { bodyPartExclusions: [...bodyPartExclusions.filter((x) => x.key !== bodyPart.key), { key: bodyPart.key, part: bodyPart.part, reason, since: new Date().toISOString() }] });
      }
      if (plan.keptSchedule.length === 0) {
        return keepDraft(`Toàn bộ lịch hiện tại đều có bài tác động lên ${bodyPart.part} nên mình chưa bỏ được mà vẫn còn lịch. Mình giữ nguyên bản nháp; bạn có thể nhờ mình tạo lại lịch khác, và đừng lưu lịch này nếu đang đau ${bodyPart.part}.`);
      }
      if (bodyPart.removal && plan.emptiedDays.length === 0) return applyBodyPartRemoval(bodyPart.key, bodyPart.part, reason, plan);
      const emptied = plan.emptiedDays.length
        ? `, trong đó ${plan.emptiedDays.length} buổi (${plan.emptiedDays.map((d) => String(d).replace(/\s*\(.*\)/, "")).join(", ")}) chỉ gồm bài ${bodyPart.part} nên sẽ không còn buổi nào`
        : "";
      const after = plan.keptSchedule.length;
      return respond(payload.weeklySchedule, payload.sessionMinutes,
        `Mình thấy lịch có ${plan.removed.length} bài tác động lên ${bodyPart.part}${emptied}. Bạn muốn mình bỏ các bài đó${plan.emptiedDays.length ? ` và các buổi chỉ có bài đó (lịch còn ${after} buổi/tuần)` : ""} không? Trả lời "đồng ý" hoặc "giữ nguyên". Mình chưa thay đổi gì.`,
        { pendingBodyPartDecision: { key: bodyPart.key, part: bodyPart.part, reason, emptiedDays: plan.emptiedDays, askedAt: new Date().toISOString() } });
    }

    const keyword = extractExerciseRevisionKeyword(trimmed);
    if (keyword) {
      // Từ khoá cũng trở thành loại trừ bền cho phần còn lại vòng đời bản nháp này (bài thay thế không được đưa lại nó, và các lần sinh lại sau áp lại).
      const nextExclusions = [...new Set([...exclusions, keyword])];
      const revised = await substituteMatchingExercises(identity, payload.weeklySchedule, [keyword], nextExclusions);
      if (revised.changedCount > 0 || revised.droppedCount > 0) {
        const parts: string[] = [];
        if (revised.changedCount > 0) parts.push(`đổi ${revised.changedCount} bài`);
        if (revised.droppedCount > 0) parts.push(`bỏ ${revised.droppedCount} bài không tìm được thay thế`);
        // Số ngày có thể co lại (bỏ bài có thể làm rỗng một ngày): giữ các thứ khớp với những ngày còn sống, theo thứ tự.
        const keptIdx = revised.weeklySchedule.map((d: any) => payload.weeklySchedule.findIndex((o: any) => o.day === d.day));
        const weekdays = payload.selectedWeekdays && keptIdx.every((i: number) => i >= 0) ? keptIdx.map((i: number) => payload.selectedWeekdays![i]) : undefined;
        return respond(revised.weeklySchedule, payload.sessionMinutes, `Mình đã ${parts.join(" và ")} liên quan đến "${keyword}" và sẽ tránh ${keyword} trong lịch này.`, { exclusions: nextExclusions, ...(weekdays ? { selectedWeekdays: weekdays } : {}) });
      }
      // The keyword matches NOTHING in this draft. Answer truthfully here (and remember the exclusion for later
      // regenerations) instead of returning null: falling through to the generic chat made the LLM claim "mình sẽ thay thế
      // các bài tập liên quan" although the draft was not changed (found by the full chat verification).
      // Only for an EXPLICIT exclusion phrase ("không có máy cable", "tránh deadlift", "bỏ squat"): any other free text
      // (questions, small talk) must keep falling through to normal chat while a draft is pending.
      if (/\b(khong (?:co|muon|dung|the|thich|can)|tranh|kieng|loai bo|bo)\b/.test(s) && !/\?/.test(trimmed)) {
        return respond(payload.weeklySchedule, payload.sessionMinutes, `Lịch hiện tại không có bài nào liên quan đến "${keyword}" nên mình chưa cần đổi gì. Mình sẽ tránh ${keyword} nếu bạn yêu cầu tạo lại hoặc chỉnh lịch này.`, { exclusions: nextExclusions });
      }
    }

    return null;
  },
  // CREATE_NUTRITION_PLAN: "tạo kế hoạch dinh dưỡng cho tôi". Xếp hàng CÙNG job BullMQ bất đồng bộ mà POST /plans/nutrition/generate sẽ làm, và trả ngay một xác nhận đã nhận: bản xem trước chỉ hiện khi tryPollOrReviseNutritionPlanDraft (bên dưới) thấy job COMPLETED ở một lượt sau.
  // Ràng buộc = những cái bắt từ tin nhắn KHỞI TẠO (resumeKnownSlots.nutritionConstraints, khắc phục M1) GỘP với text của chính lượt hiện tại: không bao giờ cái này thay cái kia.
  async proposeNutritionPlan(question: string, identity: AgentIdentity, sessionId: string, resumeKnownSlots?: Record<string, unknown>): Promise<{ answer: string; blocks: AgentBlock[] }> {
    const health = await llmService.getHealthStatus();
    if (!health.llmAvailable) {
      return { answer: "AI dinh dưỡng hiện chưa sẵn sàng (mô hình AI chưa hoạt động) — bạn thử lại sau ít phút nhé.", blocks: [] };
    }
    const constraints = mergeNutritionConstraints(
      resumeKnownSlots?.nutritionConstraints as NutritionConstraintSet | undefined,
      extractNutritionConstraints(question),
    );
    if (constraints.unsupported.length > 0) {
      return { answer: unsupportedRestrictionMessage(constraints.unsupported), blocks: [] };
    }
    const resolved = await resolveNutritionTarget(identity);
    if (!resolved.ok) return { answer: resolved.message, blocks: [] };
    const personalization = await fitnessAgentDeps.profileExtractor.extract(identity.userId, identity.authorizationHeader);
    const profile = personalization.profile as any;
    const mealsPerDay = (resumeKnownSlots?.mealsPerDay as number | undefined) ?? 3;
    const cuisineCountry = parseCuisineCountryFromText(question);
    const vietnameseRegion =
      parseVietnameseRegionFromText(question) ??
      normalizeVietnameseRegion(profile.region);
    const built = buildNutritionGenerationParams(profile.goal ?? "MAINTENANCE", mealsPerDay, constraints, resolved.target, {
      weightKg: profile.currentWeightKg, heightCm: profile.heightCm, age: profile.age, gender: profile.gender,
      bodyFatPct: profile.inBody?.bodyFatPct, activityLevel: profile.activityLevel,
      trainingDaysPerWeek: profile.training?.trainingDaysPerWeek, experienceLevel: profile.experienceLevel,
      cuisineCountry,
      vietnameseRegion,
    });
    if (!built.ok) {
      return { answer: "Mục tiêu dinh dưỡng của bạn nằm ngoài giới hạn mà bộ tạo thực đơn hỗ trợ nên mình chưa tạo tự động — bạn nhờ huấn luyện viên/chuyên gia xem giúp nhé.", blocks: [] };
    }
    let queued;
    try {
      // Danh tính của request logic này: session + id lượt ĐÃ LƯU gần nhất + đúng tham số sinh. Không đồng hồ, không dòng action. Thử lại mạng của cùng lượt thấy cùng lượt đã lưu cuối (lần thử lỗi chưa từng lưu lượt của nó), nên giữ key kể cả qua mọi mốc thời gian; một request cố ý về sau theo sau ít nhất một lượt đã lưu, nên có key mới dù tham số giống hệt.
      const idempotencyKey = await nutritionGenerationKey("propose", identity.userId, sessionId, built.params);
      queued = await conversationService.queueNutritionPlanGeneration({ userId: identity.userId, ...built.params, idempotencyKey });
    } catch (err) {
      const refusal = generationAdmissionRefusal(err);
      if (!refusal) throw err;
      return { answer: refusal, blocks: [] };
    }
    const payload: NutritionDraftPayload = {
      planId: queued.planId, jobId: queued.jobId, phase: "GENERATING", mealsPerDay, goal: profile.goal ?? null,
      constraints, target: resolved.target, cuisineCountry, vietnameseRegion, lastTouchedAt: new Date().toISOString(),
    };
    // Thử lại một request đã lưu (cùng client request id => cùng operation => cùng plan) không được để lại bản nháp chờ thứ hai trỏ vào plan đó.
    const existingDraft = await prisma.fitnessAgentAction.findFirst({
      where: { userId: identity.userId, sessionId, kind: "CREATE_NUTRITION_PLAN", status: "PENDING", expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    const alreadyDrafted = (existingDraft?.payload as { planId?: string } | null | undefined)?.planId === queued.planId;
    if (!alreadyDrafted) await prisma.fitnessAgentAction.create({
      data: {
        userId: identity.userId, sessionId, recommendationId: null,
        kind: "CREATE_NUTRITION_PLAN", risk: agentActionRisk("CREATE_NUTRITION_PLAN"),
        payload: payload as any,
        // TTL dài hơn mặc định 15 phút ở nơi khác trong file: việc sinh bản thân có thể mất ~1-2 phút, cộng thêm thời gian người dùng gửi tin nhắn kế.
        expiresAt: new Date(Date.now() + 20 * 60000),
      },
    });
    const excluded = constraints.exclusions.length ? ` Đã loại trừ: ${constraints.exclusions.map((e) => e.label).join(", ")}.` : "";
    const drift = nutritionPlanDriftSentence(resolved.target);
    const cuisineNote = cuisineCountry ? ` Mình sẽ ưu tiên phong cách món ${cuisineCountry}.` : "";
    const visibleVietnameseRegion = !cuisineCountry || cuisineCountry === "VN" ? vietnameseRegion : null;
    const regionNote = visibleVietnameseRegion ? ` Mình sẽ ưu tiên khẩu vị ${VIETNAMESE_REGION_LABELS[visibleVietnameseRegion]}.` : "";
    return {
      answer: `Mình đang tính thực đơn theo mục tiêu dinh dưỡng của bạn (${resolved.target.calories} kcal, P${resolved.target.protein}g).${excluded}${cuisineNote}${regionNote}${drift ? ` ${drift}` : ""} Việc này có thể mất khoảng 1-2 phút — bạn nhắn lại (ví dụ "xong chưa") để mình kiểm tra nhé.`,
      blocks: [],
    };
  },
  /**
   * Vòng đời bất đồng bộ nhiều lượt của CREATE_NUTRITION_PLAN. Được routePendingDraftTurn gọi (hàm quyết định bản nháp chờ nào sở hữu một lượt: khắc phục M4) với action đã chọn:
   *   một yêu cầu sửa nhận diện được (mealsPerDay +/-1 hoặc ràng buộc đã trích), ở GENERATING hoặc PREVIEW -> gộp ràng buộc (không bao giờ thay), resolve lại mục tiêu có thẩm quyền, xếp hàng lại một lần sinh ĐẦY ĐỦ MỚI;
   *   GENERATING + tin nhắn dạng-poll -> poll dòng Plan thật: COMPLETED -> kiểm lại loại trừ, PREVIEW; FAILED -> huỷ + báo;
   *   mọi thứ khác -> null để lượt rơi xuống bình thường.
   */
  async tryPollOrReviseNutritionPlanDraft(question: string, identity: AgentIdentity, sessionId: string, given?: { id: string; risk: string; expiresAt: Date; payload: unknown }): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    const trimmed = question.trim();
    if (!trimmed) return null;
    const action = given ?? await prisma.fitnessAgentAction.findFirst({
      where: { userId: identity.userId, sessionId, kind: "CREATE_NUTRITION_PLAN", status: "PENDING", expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    if (!action) return null;
    const payload = action.payload as NutritionDraftPayload;
    if (payload.phase === "FAILED") return null;
    const s = normalizeAgentText(trimmed);

    // Guard phát lại (mọi chỉnh sửa tương đối hoặc tuyệt đối xử lý bên dưới, không chỉ một cụm): nếu client request id này đã được áp lên bản nháp, trả lời từ kết quả đã lưu và KHÔNG áp lại gì: không áp lại delta, không tính phí, không job, không đổi action. Cùng id với chỉ dẫn khác bị từ chối. Chỉ dẫn mới có id mới.
    const replayId = currentClientRequestId();
    if (replayId && payload.revisionRequestId === replayId) {
      if (payload.revisionFingerprint !== fingerprintOf(s)) {
        return { answer: "Mã yêu cầu này đã được dùng cho một chỉnh sửa khác nên mình không áp dụng lại — bạn gửi chỉnh sửa như một tin nhắn mới nhé.", blocks: [] };
      }
      if (payload.phase === "PREVIEW" && payload.content) {
        return { answer: "Chỉnh sửa này đã được áp dụng trước đó — đây là thực đơn hiện tại, mình không tính lại.", blocks: [buildNutritionPlanPreviewBlock(action.id, action.risk, action.expiresAt, payload.content, payload)] };
      }
      return { answer: "Mình đã nhận chỉnh sửa này và đang tính lại thực đơn (không tính trùng) — bạn nhắn lại (ví dụ \"xong chưa\") để mình kiểm tra nhé.", blocks: [] };
    }

    let mealsPerDay = payload.mealsPerDay;
    const mealsCue = /\b(it bua hon|giam bua|bua it hon)\b/.test(s) ? -1 : /\b(nhieu bua hon|tang bua)\b/.test(s) ? 1 : 0;
    if (mealsCue !== 0) mealsPerDay = Math.max(2, Math.min(6, mealsPerDay + mealsCue));
    const newConstraints = extractNutritionConstraints(trimmed);
    const requestedCuisineCountry = parseCuisineCountryFromText(trimmed);
    const requestedVietnameseRegion = parseVietnameseRegionFromText(trimmed);
    const isRevision =
      mealsCue !== 0 ||
      !constraintSetIsEmpty(newConstraints) ||
      requestedCuisineCountry != null ||
      requestedVietnameseRegion != null;

    if (!isRevision) {
      // Chỉ poll khi tin nhắn dạng-poll: action GENERATING không bao giờ được nuốt một lượt không liên quan (M4 lỗi A).
      const isPollCue = /\b(xong|chua|san sang|the nao|ket qua|dau roi|kiem tra|thuc don|ke hoach)\b/.test(s);
      if (payload.phase !== "GENERATING" || !isPollCue) return null;
      const plan = await conversationRepository.findNutritionPlanById(payload.planId);
      if (!plan) return { answer: "Mình không tìm thấy kế hoạch dinh dưỡng vừa tạo — bạn thử nhờ mình tạo lại nhé.", blocks: [] };
      if (plan.status === PlanStatus.FAILED) {
        await prisma.fitnessAgentAction.update({ where: { id: action.id }, data: { payload: { ...payload, phase: "FAILED" } as any, status: "CANCELLED" } });
        return { answer: `Mình chưa tạo được thực đơn lúc này${withReason(plan.failReason)}. Bạn nhắn "tạo thực đơn cho tôi" để mình thử lại nhé.`, blocks: [] };
      }
      if (plan.status !== PlanStatus.COMPLETED) {
        return { answer: "Thực đơn vẫn đang được tính toán — bạn đợi thêm khoảng 1 phút rồi nhắn lại nhé.", blocks: [] };
      }
      const content = plan.plan as any;
      // Phòng thủ nhiều lớp: processor đã lọc/validate, nhưng plan vi phạm loại trừ đã khai báo không bao giờ được xem trước.
      const violations = findExclusionViolations(content, payload.constraints.exclusions.map((e) => e.key));
      if (violations.length > 0) {
        await prisma.fitnessAgentAction.update({ where: { id: action.id }, data: { payload: { ...payload, phase: "FAILED" } as any, status: "CANCELLED" } });
        return { answer: `Thực đơn vừa tính vi phạm thực phẩm bạn đã loại trừ (${violations.slice(0, 3).join(", ")}) nên mình không hiển thị. Bạn nhờ mình tạo lại nhé.`, blocks: [] };
      }
      const expiresAt = new Date(Date.now() + 20 * 60000);
      await prisma.fitnessAgentAction.update({
        where: { id: action.id },
        data: { payload: { ...payload, phase: "PREVIEW", content, contentHash: hashNutritionContent(content), lastTouchedAt: new Date().toISOString() } as any, expiresAt },
      });
      return {
        answer: `Thực đơn đã sẵn sàng (~${content.dailyCaloriesTarget} kcal/ngày, ${content.mealsPerDay} bữa). Bạn có thể yêu cầu chỉnh sửa hoặc xác nhận để lưu.`,
        blocks: [buildNutritionPlanPreviewBlock(action.id, action.risk, expiresAt, content, payload)],
      };
    }

    // Sửa. Một hạn chế mà ta không thể ÉP bị từ chối, không bao giờ lặng lẽ hạ thành gợi ý prompt (khắc phục M2).
    const keepPreview = payload.phase === "PREVIEW" && payload.content
      ? [buildNutritionPlanPreviewBlock(action.id, action.risk, action.expiresAt, payload.content, payload)] : [];
    if (newConstraints.unsupported.length > 0) {
      return { answer: unsupportedRestrictionMessage(newConstraints.unsupported), blocks: keepPreview };
    }
    const health = await llmService.getHealthStatus();
    if (!health.llmAvailable) {
      return { answer: "AI dinh dưỡng hiện chưa sẵn sàng để tính lại thực đơn — bạn thử lại sau ít phút nhé.", blocks: keepPreview };
    }
    const resolved = await resolveNutritionTarget(identity);
    if (!resolved.ok) return { answer: resolved.message, blocks: keepPreview };
    const constraints = mergeNutritionConstraints(payload.constraints ?? EMPTY_CONSTRAINTS, newConstraints);
    const cuisineCountry = requestedCuisineCountry ?? payload.cuisineCountry ?? null;
    const vietnameseRegion =
      requestedVietnameseRegion ??
      normalizeVietnameseRegion(payload.vietnameseRegion);
    const built = buildNutritionGenerationParams(payload.goal ?? "MAINTENANCE", mealsPerDay, constraints, resolved.target, { cuisineCountry, vietnameseRegion });
    if (!built.ok) return { answer: "Mục tiêu dinh dưỡng của bạn nằm ngoài giới hạn mà bộ tạo thực đơn hỗ trợ nên mình chưa tính lại tự động.", blocks: keepPreview };
    let queued;
    try {
      // Một lần sửa được khoá theo (action, lượt đã lưu gần nhất, tham số) và cố ý KHÔNG theo id plan gốc có thể đổi: thử lại sau một lần thử một phần (job đã xếp hàng, dòng action đã tiến) phải dùng lại cùng operation.
      const idempotencyKey = await nutritionGenerationKey("revise", identity.userId, sessionId, built.params, action.id);
      queued = await conversationService.queueNutritionPlanGeneration({ userId: identity.userId, ...built.params, idempotencyKey });
    } catch (err) {
      const refusal = generationAdmissionRefusal(err);
      if (!refusal) throw err;
      // Chưa xếp hàng gì và dòng action không đổi, nên bản xem trước hiện có vẫn hợp lệ và thử lại được.
      return { answer: refusal, blocks: keepPreview };
    }
    const expiresAt = new Date(Date.now() + 20 * 60000);
    const next: NutritionDraftPayload = {
      planId: queued.planId, jobId: queued.jobId, phase: "GENERATING", mealsPerDay, goal: payload.goal,
      constraints, target: resolved.target, cuisineCountry, vietnameseRegion, lastTouchedAt: new Date().toISOString(),
      ...(replayId ? { revisionRequestId: replayId, revisionFingerprint: fingerprintOf(s) } : {}),
    };
    await prisma.fitnessAgentAction.update({ where: { id: action.id }, data: { payload: next as any, expiresAt } });
    const excluded = constraints.exclusions.length ? ` Đang loại trừ: ${constraints.exclusions.map((e) => e.label).join(", ")}.` : "";
    const drift = nutritionPlanDriftSentence(resolved.target);
    const cuisineNote = cuisineCountry ? ` Mình vẫn ưu tiên phong cách món ${cuisineCountry}.` : "";
    const visibleVietnameseRegion = !cuisineCountry || cuisineCountry === "VN" ? vietnameseRegion : null;
    const regionNote = visibleVietnameseRegion ? ` Mình vẫn ưu tiên khẩu vị ${VIETNAMESE_REGION_LABELS[visibleVietnameseRegion]}.` : "";
    return {
      answer: `Mình đang tính lại TOÀN BỘ thực đơn theo yêu cầu của bạn.${excluded}${cuisineNote}${regionNote}${drift ? ` ${drift}` : ""} Có thể mất khoảng 1-2 phút — bạn nhắn lại (ví dụ "xong chưa") để mình kiểm tra nhé.`,
      blocks: [],
    };
  },
  /** Không còn bản nháp nào đang chờ, nhưng người dùng hỏi "xong chưa?" về một bản nháp vừa TẠO THẤT BẠI (đã báo một lần và đã CANCELLED).
   * REAL HTTP 2026-12-06: mọi lần hỏi "Thực đơn xong chưa?" về sau đều đi vào model và nhận lại nguyên khối mục tiêu dinh dưỡng, lặp lại sau
   * mỗi lần hỏi. Trả lời theo trạng thái thật. Chỉ áp dụng cho tin nhắn dạng hỏi tiến độ, không gây thay đổi, và chỉ với bản nháp đã thất bại
   * trong phiên này trong 30 phút gần nhất, khi chưa có bản nháp nào mới hơn. */
  async answerPollAfterFailedDraft(question: string, identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    if (mayStartMutation(classifyAgentTurnAct(question))) return null;
    if (!/\b(xong|chua|san sang|ket qua|dau roi|kiem tra)\b/.test(normalizeAgentText(question))) return null;
    const latest = await prisma.fitnessAgentAction.findFirst({
      where: { userId: identity.userId, sessionId, kind: { in: [...DRAFT_KINDS] } },
      orderBy: { createdAt: "desc" },
    });
    if (!latest || latest.status !== "CANCELLED" || (latest.payload as { phase?: string } | null)?.phase !== "FAILED") return null;
    if (Date.now() - new Date(latest.updatedAt).getTime() > 30 * 60_000) return null;
    const domain = DRAFT_DOMAIN_OF_KIND[latest.kind];
    if (domain === "NUTRITION") {
      return { answer: "Lần tạo thực đơn vừa rồi chưa thành công nên chưa có thực đơn mới để xem. Bạn nhắn \"tạo thực đơn cho tôi\" để mình thử lại nhé.", blocks: [] };
    }
    if (domain === "WORKOUT") {
      return { answer: "Lần tạo lịch tập vừa rồi chưa thành công nên chưa có lịch mới để xem. Bạn nhắn \"tạo lịch tập cho tôi\" để mình thử lại nhé.", blocks: [] };
    }
    return null;
  },

  /**
   * M4: bản NHÁP chờ nào (roadmap bundle / workout / nutrition) sở hữu lượt này. FitnessAgentAction đang chờ không phải slot workflow (bất biến AgentWorkflowSession đã duyệt không đổi); đây là chọn trong các bản nháp đã tạo:
   *   1. dấu hiệu miền tường minh trong tin nhắn chọn bản nháp mới nhất của miền đó; dấu hiệu cho >1 miền mà cả hai đều có bản nháp -> hỏi, không bao giờ đoán;
   *   2. không có dấu hiệu: chỉ bản nháp chạm gần nhất đủ điều kiện, và chỉ khi không có tác vụ KHÁC (tìm PT/program, action khác) xảy ra từ đó, để bản nháp cũ không nuốt một lượt không liên quan về sau;
   *   3. tin nhắn trần kiểu "đổi lại" với >1 bản nháp miền -> hỏi.
   */
  async routePendingDraftTurn(question: string, identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    const drafts = await prisma.fitnessAgentAction.findMany({
      where: { userId: identity.userId, sessionId, kind: { in: [...DRAFT_KINDS] }, status: "PENDING", expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    if (!drafts.length) return this.answerPollAfterFailedDraft(question, identity, sessionId);
    // Workflow boundary (V1 RC 2026-11-12): a pending draft changes only on a real revision. A QUESTION or HYPOTHETICAL turn
    // ("Nếu tập 6 buổi thì sao?", "Tập 5 buổi có nhiều không?") used to regenerate the reviewed draft. Such a turn may only
    // POLL a draft that is still being generated ("xong chưa?") — that path reads status and never revises — otherwise the
    // draft is not touched and the normal chat answers the question. Same act contract as the intent gate (agent-turn-act.ts).
    if (!mayStartMutation(classifyAgentTurnAct(question))) {
      const pollOnly = /\b(xong|chua|san sang|ket qua|dau roi|kiem tra)\b/.test(normalizeAgentText(question));
      const generating = drafts.find((a) => (a.payload as { phase?: string } | null)?.phase === "GENERATING");
      if (!pollOnly || !generating) return null;
      const DRAFT_DOMAIN = DRAFT_DOMAIN_OF_KIND[generating.kind];
      return DRAFT_DOMAIN === "WORKOUT" ? this.tryReviseWorkoutPlanDraft(question, identity, sessionId, generating)
        : DRAFT_DOMAIN === "NUTRITION" ? this.tryPollOrReviseNutritionPlanDraft(question, identity, sessionId, generating)
          : null;
    }
    const touched = (a: { createdAt: Date; payload: unknown }) => Math.max(a.createdAt.getTime(), Date.parse((a.payload as any)?.lastTouchedAt ?? "") || 0);
    drafts.sort((a, b) => touched(b) - touched(a));
    const domainOf = (a: { kind: string }): DraftDomain => DRAFT_DOMAIN_OF_KIND[a.kind];
    const dispatch = (a: (typeof drafts)[number]) =>
      domainOf(a) === "WORKOUT" ? this.tryReviseWorkoutPlanDraft(question, identity, sessionId, a)
        : domainOf(a) === "NUTRITION" ? this.tryPollOrReviseNutritionPlanDraft(question, identity, sessionId, a)
          : this.tryReviseRoadmapDraft(question, identity, sessionId, a);
    const askWhich = (domains: DraftDomain[]) => ({
      answer: `Bạn đang có nhiều bản nháp cùng lúc (${domains.map((d) => DRAFT_DOMAIN_LABEL_VI[d]).join(" và ")}). Bạn muốn chỉnh cái nào? Hãy nói rõ (ví dụ "chỉnh thực đơn"/"chỉnh lịch tập") giúp mình nhé.`,
      blocks: [] as AgentBlock[],
    });
    const pendingDomains = [...new Set(drafts.map(domainOf))];

    const cueDomains = classifyDraftDomains(question).filter((d) => pendingDomains.includes(d));
    if (cueDomains.length > 1) return askWhich(cueDomains);
    if (cueDomains.length === 1) {
      const target = drafts.find((a) => domainOf(a) === cueDomains[0]);
      return target ? dispatch(target) : null;
    }
    // Không có dấu hiệu miền tường minh.
    const current = drafts[0];
    const [latestRecommendation, latestOtherAction] = await Promise.all([
      prisma.fitnessRecommendation.findFirst({ where: { userId: identity.userId, sessionId }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
      prisma.fitnessAgentAction.findFirst({ where: { userId: identity.userId, sessionId, kind: { notIn: [...DRAFT_KINDS] } }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
    ]);
    const displacedAt = Math.max(latestRecommendation?.createdAt.getTime() ?? 0, latestOtherAction?.createdAt.getTime() ?? 0);
    if (displacedAt > touched(current)) return null;
    if (pendingDomains.length > 1 && AMBIGUOUS_REVISION_RE.test(normalizeAgentText(question))) return askWhich(pendingDomains);
    return dispatch(current);
  },
  /**
   * Giải thích MỘT ứng viên của đề xuất PT/program mới nhất đã hiện trong session này, từ các chuỗi why và điểm tương thích đã lưu, đã validate. Trả null (định tuyến thường) khi tin nhắn không phải câu hỏi "vì sao" về PT/program, hoặc không có đề xuất nào có ứng viên đó.
   */
  async tryExplainRecommendation(question: string, identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    const s = normalizeAgentText(question);
    if (!/\b(vi sao|tai sao|giai thich|why)\b/.test(s) || !/\b(pt|huan luyen vien|chuong trinh)\b/.test(s)) return null;
    const rec = await prisma.fitnessRecommendation.findFirst({ where: { userId: identity.userId, sessionId }, orderBy: { createdAt: "desc" } });
    const candidates = ((rec?.result as { candidates?: any[] } | null)?.candidates ?? []) as any[];
    if (!candidates.length) return null;
    const ordinal = s.match(/(?:thu|so|#)\s*(\d+)/)?.[1];
    const words: Record<string, number> = { nhat: 1, hai: 2, ba: 3, bon: 4, nam: 5 };
    const wordN = s.match(/\bthu\s+(nhat|hai|ba|bon|nam)\b/)?.[1];
    const n = ordinal ? Number(ordinal) : wordN ? words[wordN] : 1;
    const c = candidates[n - 1];
    if (!c) return null;
    const reasons = [...new Set<string>(((c.why ?? []) as string[]).filter((x) => typeof x === "string" && x.trim()))];
    const total = c.compatibility?.total;
    const answer = `${c.name ?? "Lựa chọn này"} (lựa chọn số ${n}) được gợi ý vì: ${reasons.length ? reasons.join(" ") : "khớp các điều kiện bạn đã đưa ra."}`
      + `${typeof total === "number" ? ` Điểm phù hợp ${total}/100 — đây là mức độ khớp với điều kiện của bạn, không phải cam kết kết quả.` : ""}`;
    return { answer, blocks: [] };
  },
  /**
   * PT Copilot bước 2: SOẠN đề xuất cho MỘT client trong danh sách của chính PT và nhờ PT duyệt (kế hoạch §5.3). Không gửi gì cho client và không dữ liệu client nào đổi, cả bây giờ lẫn khi duyệt: duyệt chỉ ghi lại việc PT chấp nhận bản nháp (được fitness-service kiểm toán, và nó kiểm lại quan hệ).
   * Template xác định trên bằng chứng của danh sách; không dùng model.
   */
  async proposePtClientActions(question: string, identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    const windowDays = parseRosterWindow(question);
    let view;
    try {
      view = await fitnessAgentDeps.tools.getRosterAdherence(identity, windowDays);
    } catch (err) {
      logger.warn({ err: (err as Error).message, userId: identity.userId }, "[pt-copilot] roster unavailable for a proposal");
      return { answer: "Mình chưa đọc được dữ liệu của các client lúc này nên chưa soạn đề xuất — bạn thử lại sau ít phút nhé.", blocks: [] };
    }
    if (view.summary.totalClients === 0) return { answer: formatRosterOverview(view as any, new Map()), blocks: [] };
    const names = await fitnessAgentDeps.tools.getActiveClientNames(identity);
    const picked = pickProposalClient(question, view.clients as any, names);
    if (picked.kind === "NOT_FOUND") return { answer: "Mình không thấy client nào trong danh sách của bạn khớp với tên bạn nêu. Bạn nói lại tên (hoặc để mình chọn client cần chú ý nhất) nhé.", blocks: [] };
    if (picked.kind === "AMBIGUOUS") return { answer: `Có nhiều client khớp: ${picked.labels.join("; ")}. Bạn nói rõ hơn là client nào nhé.`, blocks: [] };
    if (picked.kind === "NONE_FLAGGED") return { answer: `Hiện không có client nào cần xử lý hay chú ý theo dữ liệu ${windowDays} ngày gần nhất nên mình chưa soạn đề xuất. Bạn có thể nêu tên một client cụ thể nếu muốn.`, blocks: [] };
    const proposals = buildClientProposals(picked.row, picked.label, windowDays);
    if (proposals.length === 0) {
      return { answer: `Theo dữ liệu ${windowDays} ngày gần nhất, ${picked.label} chưa có điểm nào cần đề xuất xử lý (trạng thái: ${picked.row.status === "ON_TRACK" ? "đang ổn" : "chưa đủ dữ liệu"}), nên mình không soạn gì thêm.`, blocks: [] };
    }
    const basedOn = [...new Set(proposals.flatMap((p) => p.basedOn))];
    const action = await prisma.fitnessAgentAction.create({
      data: {
        userId: identity.userId, sessionId, recommendationId: null,
        kind: "PT_CLIENT_ACTION_PROPOSAL", risk: "MEDIUM",
        payload: { clientUserId: picked.row.clientUserId, clientLabel: picked.label, windowDays, status: picked.row.status, proposals, basedOn } as any,
        expiresAt: new Date(Date.now() + 60 * 60000),
      },
    });
    return {
      answer: `Mình đã soạn ${proposals.length} đề xuất cho ${picked.label} dựa trên dữ liệu ${windowDays} ngày gần nhất. Đây chỉ là bản nháp để bạn duyệt: mình KHÔNG gửi tin nhắn và KHÔNG thay đổi dữ liệu của client.`,
      blocks: [{
        type: "ACTION_CONFIRMATION", actionId: action.id, kind: "PT_CLIENT_ACTION_PROPOSAL", risk: action.risk,
        title: "Đề xuất chăm sóc client (bản nháp)",
        summary: { clientLabel: picked.label, status: picked.row.status, windowDays, basedOn, proposals: proposals.map((p) => ({ type: p.type, title: p.title, body: p.body })) },
        expiresAt: action.expiresAt.toISOString(),
        note: "Xác nhận chỉ ghi lại việc bạn đã duyệt bản nháp này (có lưu vết). Mình không gửi gì cho client và không sửa lịch tập/thực đơn — nếu dùng, bạn tự gửi/thực hiện.",
      }],
    };
  },
  /** Tổng quan danh sách của PT Copilot (chỉ đọc; không model). Chỉ trả null khi câu hỏi không dành cho handler này. */
  async tryPtRosterOverview(question: string, identity: AgentIdentity): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    let view;
    try {
      view = await fitnessAgentDeps.tools.getRosterAdherence(identity, parseRosterWindow(question));
    } catch (err) {
      logger.warn({ err: (err as Error).message, userId: identity.userId }, "[pt-copilot] roster adherence unavailable");
      return { answer: "Mình chưa đọc được dữ liệu tuân thủ của các client lúc này nên chưa nhận định gì — bạn thử lại sau ít phút nhé.", blocks: [] };
    }
    const names = view.summary.totalClients > 0 ? await fitnessAgentDeps.tools.getActiveClientNames(identity) : new Map<string, string>();
    return { answer: formatRosterOverview(view as any, names), blocks: [] };
  },
  async tryConfirmationBoundary(question: string, identity: AgentIdentity, sessionId: string, correlationId?: string): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    const intent = classifyConfirmationUtterance(question);
    if (!intent) return null;
    if (await workflowStateRepository.findActive(identity.userId, sessionId)) return null;
    // A yes/no question the agent itself asked about the pending workout draft ("bỏ các buổi chỉ có bài chân?") is answered by the
    // draft revision loop: here "đồng ý" means "yes, remove those exercises", not "save". parseBodyPartDecisionAnswer never accepts a
    // message that mentions saving/confirming, so "ok lưu đi" still reaches this boundary and still saves nothing.
    if (parseBodyPartDecisionAnswer(normalizeAgentText(question))) {
      const open = await prisma.fitnessAgentAction.findFirst({
        where: { userId: identity.userId, sessionId, kind: "CREATE_WORKOUT_PLAN", status: "PENDING", expiresAt: { gt: new Date() } },
        orderBy: { createdAt: "desc" }, select: { payload: true },
      });
      if ((open?.payload as { pendingBodyPartDecision?: unknown } | null)?.pendingBodyPartDecision) return null;
    }
    // Sửa X4-T10 (docs/conversational-intelligence-x4-t10-final-fix.md), "Phát hiện chặn mới: X4-T10" ở bản duyệt cuối của Codex: bản trước lấy `take: 10` dòng theo `updatedAt desc` và dựa vào lần quét "mọi PENDING/EXECUTING còn sống thắng" của `deriveConfirmationState` trên mảng đã lấy, nhưng một action còn sống xếp thứ 11
    // (sau 10 dòng kết thúc mới hơn trong cùng session) bị loại hoàn toàn khỏi tập đã lấy, nên lần quét không bao giờ thấy nó. Đây không phải lỗi ưu tiên (logic quét đúng); đó là lỗi TẦM NHÌN: không cửa sổ `take: N` nào chứng minh được an toàn, vì một session đối nghịch (hoặc sống lâu) luôn có thể tích luỹ nhiều hơn N dòng kết thúc.
    //
    // Sửa bằng hai truy vấn có phạm vi ngữ nghĩa thay vì một truy vấn có cửa sổ:
    //  1. Mọi dòng đang SỐNG (EXECUTING, hoặc PENDING với expiresAt còn trong tương lai): chính WHERE giới hạn nó vào tập sống nhỏ, nên không cần và không thể vượt cửa sổ.
    //  2. Chỉ khi (1) không thấy gì: đúng một dòng cập nhật gần nhất toàn bộ (`findFirst`, vốn take:1): đúng cho "sự kiện kết thúc mới nhất" bất kể có bao nhiêu dòng kết thúc khác, vì theo định nghĩa không dòng nào còn sống nếu ta tới nhánh này.
    // Cũng giữ nguyên sửa thứ tự sự kiện (docs/conversational-intelligence-final-x4-runtime-closure.md): cả hai truy vấn sắp theo `updatedAt`, không bao giờ `createdAt`. `updatedAt` của một dòng PENDING được đặt lúc tạo và không tiến chỉ vì TTL hết (hết hạn tính từ `expiresAt` lúc đọc, không bao giờ lưu): bộ lọc
    // `expiresAt: { gt: now }` của truy vấn 1 mới là thứ loại đúng một dòng cũ-nhưng-vẫn-"PENDING" theo chữ khỏi tập sống, không phải so sánh `updatedAt`.
    const now = new Date();
    const liveAction = await prisma.fitnessAgentAction.findFirst({
      where: { userId: identity.userId, sessionId, OR: [{ status: "EXECUTING" }, { status: "PENDING", expiresAt: { gt: now } }] },
      orderBy: { updatedAt: "desc" }, select: { status: true, expiresAt: true, updatedAt: true },
    });
    const terminalAction = liveAction ? null : await prisma.fitnessAgentAction.findFirst({
      where: { userId: identity.userId, sessionId },
      orderBy: { updatedAt: "desc" }, select: { status: true, expiresAt: true, updatedAt: true },
    });
    const actions = liveAction ? [liveAction] : terminalAction ? [terminalAction] : [];
    const actionState = deriveConfirmationState(actions, now);
    // Bổ sung X4 (docs/conversational-intelligence-x4-followup-fix.md): FitnessAgentAction và AgentWorkflowSession (ví dụ xác nhận profile UPDATE_GOAL đã hoàn tất) là hai nguồn trạng thái độc lập, phạm vi riêng: gộp theo độ mới để một thay đổi profile đã lưu thật không bao giờ bị phủ nhận sai chỉ vì không có dòng action nào đại diện nó.
    // Sửa thứ tự sự kiện X4, Defect B (docs/conversational-intelligence-x4-event-ordering-fix.md): `actions[0]` (nay mới nhất theo updatedAt) là CHÍNH dòng mà status quyết định `actionState` ở mọi nhánh không-PENDING/EXECUTING của deriveConfirmationState: `updatedAt` của nó (thời điểm chuyển trạng thái thật: confirm/cancel/execute) là cái phải so với `updatedAt` của workflow profile.
    const profileWorkflow = await workflowStateRepository.findLatestProfileConfirmation(identity.userId, sessionId);
    const state = mergeConfirmationState(actionState, actions[0]?.updatedAt ?? null, profileWorkflow);
    logger.info({ correlationId, userId: identity.userId, sessionId, intent, state, actionState, hasProfileWorkflow: !!profileWorkflow }, "ci_confirmation_boundary");
    return { answer: confirmationBoundaryAnswer(intent, state), blocks: [] };
  },
  /** L1 — "Bỏ qua" on a workout/nutrition preview really cancels the draft
   * (so the UI label is truthful and the draft stops receiving later turns). */
  /**
   * Gộp ràng buộc dinh dưỡng tìm thấy ở BẤT KỲ lượt nào của workflow CREATE_NUTRITION_PLAN đang hoạt động và còn thu thập vào NutritionConstraintSet đã lưu của nó (gộp có kiểu: loại trùng theo khoá chuẩn, không bao giờ thay). Không trả lời slot đang chờ: orchestrator chung làm ngay sau.
   * Chỉ trả kết quả KHI tin nhắn thêm một loại trừ cứng không ép được: nó bị từ chối ngay và workflow bị huỷ (nhất quán với chính sách của tin nhắn khởi tạo: không xếp hàng gì và không bỏ lặng lẽ gì), để người dùng nêu lại yêu cầu mà không có mệnh đề không hỗ trợ.
   */
  async accumulateNutritionWorkflowConstraints(question: string, identity: AgentIdentity, sessionId: string, intentKind: string | null): Promise<{ answer: string; blocks: AgentBlock[] } | null> {
    if (intentKind !== null && intentKind !== "CREATE_NUTRITION_PLAN") return null;
    const active = await workflowStateRepository.findActive(identity.userId, sessionId);
    if (!active || active.workflowType !== "CREATE_NUTRITION_PLAN" || active.status !== "COLLECTING_SLOTS") return null;
    const found = extractNutritionConstraints(question);
    if (constraintSetIsEmpty(found)) return null;
    const slots = ((active.slotsJson as Record<string, unknown>) ?? {});
    if (found.unsupported.length > 0) {
      await workflowStateRepository.cancel(active.id);
      return { answer: `${unsupportedRestrictionMessage(found.unsupported)} Mình đã dừng yêu cầu tạo thực đơn này — bạn gửi lại yêu cầu (kèm các thực phẩm loại trừ hỗ trợ được) để mình tạo nhé.`, blocks: [] };
    }
    const merged = mergeNutritionConstraints(slots.nutritionConstraints as NutritionConstraintSet | undefined, found);
    await workflowStateRepository.update(active.id, { slotsJson: { ...slots, nutritionConstraints: merged }, extendExpiry: true });
    return null;
  },
  async dismissDraft(identity: AgentIdentity, actionId: string): Promise<AgentBlock> {
    const action = await prisma.fitnessAgentAction.findFirst({ where: { id: actionId, userId: identity.userId } });
    if (!action) throw fail("Action not found", 404);
    await ownSession(identity, action.sessionId);
    // NUTRITION_LOG_MEAL (2026-12-06): đề xuất ghi bữa ăn cho sai món chỉ có thể chờ 15 phút cho hết hạn — nút "Để sau" trên thẻ vẫn giữ
    // nó ở trạng thái xác nhận được. "Không ghi" phải thật sự huỷ nó.
    if (action.kind !== "CREATE_WORKOUT_PLAN" && action.kind !== "CREATE_NUTRITION_PLAN" && action.kind !== "PT_CLIENT_ACTION_PROPOSAL" && action.kind !== "NUTRITION_LOG_MEAL") throw fail("Action cannot be dismissed", 400);
    // MỘT UPDATE có điều kiện nguyên tử cạnh tranh với claim PENDING -> EXECUTING của confirm. Response suy ra từ trạng thái thật sự thắng, không bao giờ từ cái được yêu cầu: dismiss không được nói "chưa lưu gì" khi xác nhận đã sở hữu (hoặc đã xong) lần ghi.
    const won = (await prisma.fitnessAgentAction.updateMany({
      where: { id: action.id, userId: identity.userId, status: "PENDING" },
      data: { status: "CANCELLED" },
    })).count === 1;
    if (won && action.kind === "PT_CLIENT_ACTION_PROPOSAL") {
      // ghi audit việc bỏ qua theo kiểu best effort; lỗi không bao giờ chặn PT bỏ qua
      const p = action.payload as any;
      await fitnessAgentDeps.tools.recordPtProposalDecision(identity, String(p?.clientUserId), {
        decision: "DISMISSED", proposalId: action.id, proposalTypes: [...new Set(((p?.proposals ?? []) as Array<{ type: string }>).map((x) => x.type))],
        basedOnCount: Array.isArray(p?.basedOn) ? p.basedOn.length : 0,
      }).catch((err: any) => logger.warn({ err: err?.message }, "[pt-copilot] dismissal audit not recorded"));
      return { type: "ACTION_RESULT", message: "Đã bỏ qua đề xuất này — mình không gửi và không thay đổi gì cho client." };
    }
    if (won && action.kind === "NUTRITION_LOG_MEAL") return { type: "ACTION_RESULT", message: "Đã bỏ qua — mình không ghi bữa ăn này." };
    if (won) return { type: "ACTION_RESULT", message: "Đã bỏ qua bản nháp này — chưa lưu gì vào hệ thống." };
    const latest = await prisma.fitnessAgentAction.findFirst({ where: { id: action.id, userId: identity.userId }, select: { status: true } });
    if (latest?.status === "COMPLETED") return { type: "ACTION_RESULT", message: "Bản này đã được lưu vào hệ thống trước đó nên không thể bỏ qua." };
    if (latest?.status === "EXECUTING") return { type: "ACTION_RESULT", message: "Bản này đang được lưu nên không thể bỏ qua lúc này." };
    return { type: "ACTION_RESULT", message: "Đã bỏ qua bản nháp này — chưa lưu gì vào hệ thống." }; // already CANCELLED: idempotent
  },
  // Quản lý roadmap qua chat, cho roadmap ĐÃ CÓ. Kiểm trạng thái chỉ-đọc trả lời thẳng (không cần xác nhận, như tra cứu lịch tập ở nơi khác); advance/rebuild/archive đều đi qua cùng luồng propose -> ACTION_CONFIRMATION -> execute() như mọi lần ghi thật khác trong file này.
  async answerRoadmapStatus(identity: AgentIdentity): Promise<{ answer: string; blocks: AgentBlock[] }> {
    // Dạng response đã xác nhận trực tiếp: { roadmap, phases, activePhase, activeCycle, ... }: phases/activePhase/activeCycle là anh em của roadmap, không lồng trong nó.
    let data: any;
    try {
      data = await fitnessAgentDeps.tools.getCurrentRoadmap(identity);
    } catch (err: any) {
      if (err?.status === 404) {
        return { answer: "Bạn chưa có lộ trình nào đang hoạt động. Hãy nhờ mình lên lộ trình mới nếu bạn muốn.", blocks: [] };
      }
      return { answer: "Mình chưa lấy được thông tin lộ trình của bạn lúc này. Vui lòng thử lại sau.", blocks: [] };
    }
    const phases = Array.isArray(data.phases) ? data.phases : [];
    const activePhase = data.activePhase ?? null;
    const activeIndex = activePhase ? phases.findIndex((p: any) => p.id === activePhase.id) : -1;
    const lines = [
      `Lộ trình hiện tại của bạn: mục tiêu ${data.roadmap?.goalType ?? "chưa rõ"}, đang ở giai đoạn ${activeIndex >= 0 ? activeIndex + 1 : "?"}/${phases.length}${activePhase?.name ? ` (${activePhase.name})` : ""}.`,
    ];
    if (activePhase) {
      lines.push(data.activeCycle
        ? "Bạn đang có 1 chu kỳ tập đang chạy trong giai đoạn này."
        : "Giai đoạn này chưa có chu kỳ tập nào đang chạy.");
    }
    return { answer: lines.join(" "), blocks: [] };
  },
  async proposeRoadmapAdvance(identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] }> {
    let data: any;
    try {
      data = await fitnessAgentDeps.tools.getCurrentRoadmap(identity);
    } catch {
      return { answer: "Bạn chưa có lộ trình nào đang hoạt động để chuyển giai đoạn.", blocks: [] };
    }
    const roadmap = data.roadmap;
    const phases = Array.isArray(data.phases) ? data.phases : [];
    const activePhase = data.activePhase ?? null;
    const activeIndex = activePhase ? phases.findIndex((p: any) => p.id === activePhase.id) : -1;
    const nextPhase = activeIndex >= 0 ? phases[activeIndex + 1] : null;
    const action = await prisma.fitnessAgentAction.create({
      data: {
        userId: identity.userId, sessionId, recommendationId: null,
        kind: "ROADMAP_ADVANCE", risk: agentActionRisk("ROADMAP_ADVANCE"),
        // activePhaseId được lấy ngay bây giờ để execute() kiểm được một chuyển phase thật sự đã xảy ra: đã xác nhận trực tiếp: advanceRoadmap của fitness-roadmap.service.ts lặng lẽ no-op (200 OK, không đổi gì) khi phase hiện tại vẫn còn cycle ACTIVE, và không trường nào trong response phân biệt điều đó với một chuyển phase thật.
        payload: { roadmapId: roadmap.id, activePhaseIdBefore: activePhase?.id ?? null },
        expiresAt: new Date(Date.now() + 15 * 60000),
      },
    });
    return {
      answer: `Bạn đang ở giai đoạn ${activeIndex >= 0 ? activeIndex + 1 : "?"}/${phases.length}${activePhase?.name ? ` (${activePhase.name})` : ""}. Xác nhận sẽ chuyển sang giai đoạn tiếp theo${nextPhase?.name ? ` (${nextPhase.name})` : ""} nếu đủ điều kiện.`,
      blocks: [{
        type: "ACTION_CONFIRMATION", actionId: action.id, kind: "ROADMAP_ADVANCE", risk: action.risk,
        title: "Chuyển sang giai đoạn tiếp theo",
        summary: { currentPhase: activePhase?.name ?? null, nextPhase: nextPhase?.name ?? null },
        expiresAt: action.expiresAt.toISOString(),
        note: "Nếu chưa có chu kỳ tập nào hoàn thành và được đánh giá trong giai đoạn hiện tại, thao tác này sẽ báo lỗi và không thay đổi gì.",
      }],
    };
  },
  async proposeRoadmapRebuild(identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] }> {
    let roadmap: any;
    try {
      roadmap = (await fitnessAgentDeps.tools.getCurrentRoadmap(identity)).roadmap;
    } catch {
      return { answer: "Bạn chưa có lộ trình nào đang hoạt động để xây lại.", blocks: [] };
    }
    let proposal: any;
    try {
      proposal = await fitnessAgentDeps.tools.previewRoadmapRebuild(identity, roadmap.id as string);
    } catch (err: any) {
      return { answer: `Mình chưa xây lại được lộ trình lúc này — ${err?.message ?? "cần có một chu kỳ tập vừa được đánh giá (ADJUST/DELOAD/REBUILD) trước khi xây lại"}.`, blocks: [] };
    }
    const proposedPhases = Array.isArray(proposal.proposedPhases) ? proposal.proposedPhases : [];
    const action = await prisma.fitnessAgentAction.create({
      data: {
        userId: identity.userId, sessionId, recommendationId: null,
        kind: "ROADMAP_REBUILD", risk: agentActionRisk("ROADMAP_REBUILD"),
        payload: { roadmapId: roadmap.id, assessmentId: proposal.assessmentId },
        expiresAt: new Date(Date.now() + 15 * 60000),
      },
    });
    return {
      answer: `Mình đề xuất xây lại ${proposedPhases.length} giai đoạn còn lại của lộ trình dựa trên đánh giá chu kỳ gần nhất. Xác nhận bên dưới nếu bạn muốn áp dụng thật — các giai đoạn chưa bắt đầu hiện tại sẽ được thay thế.`,
      blocks: [{
        type: "ACTION_CONFIRMATION", actionId: action.id, kind: "ROADMAP_REBUILD", risk: action.risk,
        title: "Xây lại lộ trình",
        summary: { phaseCount: proposedPhases.length, phases: proposedPhases.map((p: any) => p.name).filter(Boolean) },
        expiresAt: action.expiresAt.toISOString(),
        note: "Xác nhận sẽ hoàn thành giai đoạn hiện tại, bỏ các giai đoạn cũ chưa bắt đầu, và tạo + kích hoạt các giai đoạn mới này.",
      }],
    };
  },
  async proposeRoadmapArchive(identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] }> {
    let roadmap: any;
    let isDraft = false;
    try {
      roadmap = (await fitnessAgentDeps.tools.getCurrentRoadmap(identity)).roadmap;
    } catch {
      try {
        roadmap = (await fitnessAgentDeps.tools.getCurrentDraftRoadmap(identity)).roadmap;
        isDraft = true;
      } catch {
        return { answer: "Bạn chưa có lộ trình nào (đang hoạt động hoặc bản nháp) để lưu trữ.", blocks: [] };
      }
    }
    const action = await prisma.fitnessAgentAction.create({
      data: {
        userId: identity.userId, sessionId, recommendationId: null,
        kind: "ROADMAP_ARCHIVE", risk: agentActionRisk("ROADMAP_ARCHIVE"),
        payload: { roadmapId: roadmap.id },
        expiresAt: new Date(Date.now() + 15 * 60000),
      },
    });
    return {
      answer: `Xác nhận sẽ lưu trữ (archive) ${isDraft ? "bản nháp" : "lộ trình đang hoạt động"} mục tiêu ${roadmap.goalType ?? ""} hiện tại của bạn. Sau đó bạn có thể tạo lộ trình mới.`,
      blocks: [{
        type: "ACTION_CONFIRMATION", actionId: action.id, kind: "ROADMAP_ARCHIVE", risk: action.risk,
        title: "Lưu trữ lộ trình hiện tại",
        summary: { goalType: roadmap.goalType ?? null, isDraft },
        expiresAt: action.expiresAt.toISOString(),
        note: isDraft ? undefined : "Không thể lưu trữ khi đang có giai đoạn ACTIVE — hãy hoàn thành hoặc chuyển giai đoạn trước nếu cần.",
      }],
    };
  },
  // Quản lý training cycle qua chat, cho cycle đang ACTIVE. EVALUATE (intent có sẵn, riêng) đã xử lý các câu hỏi trạng thái/tiến độ chỉ-đọc "cycle của tôi đang thế nào": hai hàm này chỉ kích hoạt với động từ đóng/huỷ tường minh (xem fitness-agent-intent.ts).
  async proposeCycleComplete(identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] }> {
    let active: any;
    try {
      active = await fitnessAgentDeps.tools.getActiveCycle(identity);
    } catch (err: any) {
      if (err?.status === 404) return { answer: "Bạn chưa có chu kỳ tập nào đang hoạt động.", blocks: [] };
      return { answer: "Mình chưa lấy được thông tin chu kỳ tập của bạn lúc này. Vui lòng thử lại sau.", blocks: [] };
    }
    const cycle = active.cycle;
    const action = await prisma.fitnessAgentAction.create({
      data: {
        userId: identity.userId, sessionId, recommendationId: null,
        kind: "CYCLE_COMPLETE", risk: agentActionRisk("CYCLE_COMPLETE"),
        payload: { cycleId: cycle.id },
        expiresAt: new Date(Date.now() + 15 * 60000),
      },
    });
    return {
      answer: `Xác nhận sẽ hoàn thành chu kỳ tập "${cycle.name ?? ""}" hiện tại của bạn. Sau khi hoàn thành, mình sẽ tự đánh giá kết quả dựa trên dữ liệu tập luyện thật.`,
      blocks: [{
        type: "ACTION_CONFIRMATION", actionId: action.id, kind: "CYCLE_COMPLETE", risk: action.risk,
        title: "Hoàn thành chu kỳ tập hiện tại",
        summary: { cycleName: cycle.name ?? null, goal: cycle.goal ?? null },
        expiresAt: action.expiresAt.toISOString(),
        note: "Chu kỳ sẽ đóng lại và được đánh giá tự động — nếu chưa đủ buổi tập được ghi nhận, đánh giá sẽ báo \"chưa đủ dữ liệu\" thay vì một kết luận sai.",
      }],
    };
  },
  async proposeCycleCancel(identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] }> {
    let active: any;
    try {
      active = await fitnessAgentDeps.tools.getActiveCycle(identity);
    } catch {
      return { answer: "Bạn chưa có chu kỳ tập nào đang hoạt động để hủy.", blocks: [] };
    }
    const cycle = active.cycle;
    const action = await prisma.fitnessAgentAction.create({
      data: {
        userId: identity.userId, sessionId, recommendationId: null,
        kind: "CYCLE_CANCEL", risk: agentActionRisk("CYCLE_CANCEL"),
        payload: { cycleId: cycle.id },
        expiresAt: new Date(Date.now() + 15 * 60000),
      },
    });
    return {
      answer: `Xác nhận sẽ hủy chu kỳ tập "${cycle.name ?? ""}" hiện tại — chu kỳ này sẽ không được tính vào lịch sử đánh giá.`,
      blocks: [{
        type: "ACTION_CONFIRMATION", actionId: action.id, kind: "CYCLE_CANCEL", risk: action.risk,
        title: "Hủy chu kỳ tập hiện tại",
        summary: { cycleName: cycle.name ?? null },
        expiresAt: action.expiresAt.toISOString(),
        note: "Chu kỳ sẽ bị hủy, không thể hoàn tác.",
      }],
    };
  },
  /**
   * "Gửi plan hiện tại cho PT xem": CHỈ XEM TRƯỚC. Resolve chương trình nào (id + version đơn điệu) và PT nào (hợp đồng ACTIVE, đã xác minh với user-service) sẽ nhận nó, và tạo một action xác nhận PENDING. Không gửi gì cho đến khi người dùng xác nhận; PT không bao giờ được chọn hộ người dùng khi có nhiều PT;
   * quyết định của PT là của họ (agent này không duyệt được, và không tạo hay đổi được hợp đồng). Fail closed khi không đọc được danh sách hợp đồng.
   */
  async proposePlanReviewSubmit(identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] }> {
    let program: Awaited<ReturnType<typeof fitnessAgentDeps.tools.getCurrentProgramForReview>>;
    try {
      program = await fitnessAgentDeps.tools.getCurrentProgramForReview(identity);
    } catch {
      return { answer: "Mình chưa lấy được kế hoạch tập hiện tại của bạn lúc này. Vui lòng thử lại sau.", blocks: [] };
    }
    if (!program) return { answer: "Bạn chưa có kế hoạch tập hiện tại để gửi cho PT. Hãy tạo hoặc áp dụng một kế hoạch trước nhé.", blocks: [] };

    let contracts: Awaited<ReturnType<typeof fitnessAgentDeps.tools.getActivePtContracts>>;
    try {
      contracts = await fitnessAgentDeps.tools.getActivePtContracts(identity);
    } catch {
      return { answer: "Mình chưa xác minh được hợp đồng PT của bạn lúc này nên chưa gửi gì cả. Vui lòng thử lại sau ít phút.", blocks: [] };
    }
    const pts = [...new Map(contracts.map((c) => [c.ptUserId, c])).values()];
    if (pts.length === 0) {
      return { answer: "Bạn chưa có hợp đồng PT còn hiệu lực nên chưa thể gửi kế hoạch để PT duyệt. Bạn có thể tìm PT phù hợp trước, rồi gửi kế hoạch sau.", blocks: [] };
    }
    if (pts.length > 1) {
      return { answer: "Bạn đang có hợp đồng với nhiều PT. Để tránh gửi nhầm, hãy mở trang Nhật ký tập và bấm “Gửi PT duyệt” để chọn đúng PT.", blocks: [] };
    }
    const pt = pts[0];
    const programName = program.name ?? "Kế hoạch tập hiện tại";
    const payload = { programId: program.id, programVersion: program.version ?? null, programName, ptUserId: pt.ptUserId, ptName: pt.name };

    // Hỏi lại cùng plan/PT khi thẻ vẫn đang chờ thì dùng lại nó (không chất đống các xác nhận giống hệt).
    const pending = await prisma.fitnessAgentAction.findFirst({
      where: { userId: identity.userId, sessionId, kind: "SEND_PLAN_TO_PT_REVIEW", status: "PENDING", expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    const same = pending && (pending.payload as any)?.programId === payload.programId && (pending.payload as any)?.programVersion === payload.programVersion
      && (pending.payload as any)?.ptUserId === payload.ptUserId;
    const action = same ? pending! : await prisma.fitnessAgentAction.create({
      data: {
        userId: identity.userId, sessionId, recommendationId: null,
        kind: "SEND_PLAN_TO_PT_REVIEW", risk: agentActionRisk("SEND_PLAN_TO_PT_REVIEW"),
        payload, expiresAt: new Date(Date.now() + 15 * 60000),
      },
    });
    const ptLabel = pt.name ? `PT ${pt.name}` : "PT của bạn";
    return {
      answer: `Mình sẽ gửi kế hoạch “${programName}” cho ${ptLabel} để xem và duyệt. Hãy kiểm tra thông tin bên dưới và xác nhận — mình chưa gửi gì cho tới khi bạn bấm Xác nhận.`,
      blocks: [{
        type: "ACTION_CONFIRMATION", actionId: action.id, kind: "SEND_PLAN_TO_PT_REVIEW", risk: action.risk,
        title: "Gửi kế hoạch cho PT duyệt",
        summary: { programName, ptName: pt.name ?? null, programVersion: payload.programVersion },
        expiresAt: action.expiresAt.toISOString(),
        note: `Gửi “${programName}” cho ${ptLabel}. Chỉ chia sẻ nội dung kế hoạch (ngày tập, bài tập, số hiệp/lần) — không kèm chỉ số InBody hay hồ sơ sức khoẻ. PT sẽ duyệt hoặc yêu cầu chỉnh sửa; mình không tự duyệt thay PT. Nếu bạn sửa kế hoạch trước khi xác nhận, mình sẽ không gửi bản cũ.`,
      }],
    };
  },
  // Buổi tập của hôm nay theo lịch: start/skip/cancel qua chat. Cố ý giới hạn ở thao tác mức buổi (xem comment của AgentActionKindSchema dùng chung): hoàn thành từng bài/từng set trong buổi đang chạy cần trạng thái thời gian thực, không phải xác nhận chat một lần.
  // Một hàm propose dùng chung vì START/SKIP/CANCEL chỉ khác động từ và lời gọi tool nào chạy khi xác nhận.
  async proposeWorkoutSession(identity: AgentIdentity, sessionId: string, kind: "WORKOUT_START" | "WORKOUT_SKIP" | "WORKOUT_CANCEL"): Promise<{ answer: string; blocks: AgentBlock[] }> {
    const LABEL: Record<typeof kind, { title: string; verb: string; note: string }> = {
      WORKOUT_START: { title: "Bắt đầu buổi tập hôm nay", verb: "bắt đầu", note: "Buổi tập sẽ chuyển sang trạng thái đang tập." },
      WORKOUT_SKIP: { title: "Bỏ qua buổi tập hôm nay", verb: "bỏ qua", note: "Buổi tập hôm nay sẽ được đánh dấu là đã bỏ qua." },
      WORKOUT_CANCEL: { title: "Hủy buổi tập hôm nay", verb: "hủy", note: "Buổi tập hôm nay sẽ bị hủy." },
    };
    const schedules = await fitnessAgentDeps.tools.getTodaySchedule(identity);
    const schedule = (schedules as any[])[0];
    if (!schedule) {
      return { answer: "Bạn chưa có buổi tập nào được lên lịch cho hôm nay.", blocks: [] };
    }
    const dayTitle = schedule.programDay?.title ?? schedule.programDay?.program?.name ?? null;
    const action = await prisma.fitnessAgentAction.create({
      data: {
        userId: identity.userId, sessionId, recommendationId: null,
        kind, risk: agentActionRisk(kind),
        payload: { scheduleId: schedule.id },
        expiresAt: new Date(Date.now() + 15 * 60000),
      },
    });
    return {
      answer: `Xác nhận sẽ ${LABEL[kind].verb} buổi tập hôm nay${dayTitle ? ` ("${dayTitle}")` : ""}.`,
      blocks: [{
        type: "ACTION_CONFIRMATION", actionId: action.id, kind, risk: action.risk,
        title: LABEL[kind].title,
        summary: { dayTitle: dayTitle ?? null, status: schedule.status ?? null },
        expiresAt: action.expiresAt.toISOString(),
        note: LABEL[kind].note,
      }],
    };
  },
};
