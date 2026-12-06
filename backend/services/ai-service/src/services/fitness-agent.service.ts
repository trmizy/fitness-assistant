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

/** Draft-scoped avoidance of a body part (see tryReviseWorkoutPlanDraft). */
type BodyPartExclusion = { key: BodyPartKey; part: string; reason: "PAIN" | "PREFERENCE"; since: string };
/** The agent's own open yes/no question about a body-part removal, bound to the draft it was asked about. */
type PendingBodyPartDecision = { key: BodyPartKey; part: string; reason: "PAIN" | "PREFERENCE"; emptiedDays: string[]; askedAt: string };
import { ApiError, RateLimitedError, RateLimitUnavailableError } from "../errors/api-error";
import { fingerprintOf } from "./generation-operations";
import { currentClientRequestId } from "./request-identity";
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
import { parseFitnessAgentIntent, normalizeAgentText } from "./fitness-agent-intent";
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
import { runWorkflowTurn, registerWorkflow, RESUME_SENTINEL } from "../agent-workflow/orchestrator";
import { workflowStateRepository } from "../agent-workflow/workflow-state.repository";
import { createRoadmapWorkflow } from "../agent-workflow/workflows/roadmap.workflow";
import { findPtWorkflow, findTrainingProgramWorkflow, resolveBudgetPreference } from "../agent-workflow/workflows/find-pt-program.workflow";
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
import { tryReviseRecommendation } from "./revision/pt-program-revision";
import { tryReviseNutritionTarget } from "./revision/nutrition-revision";
import { tryExplainUnsupportedPermanentSwap } from "./revision/workout-guards";
import { parseSubstituteSavedExerciseRequest, parseDayFilter, findOccurrencesByName } from "./revision/substitute-saved-exercise";
import { exercisesPerDayFor, convertAiPlanToDraft } from "./ai-workout-draft";

registerWorkflow(createRoadmapWorkflow);
registerWorkflow(findPtWorkflow);
registerWorkflow(findTrainingProgramWorkflow);
registerWorkflow(createWorkoutPlanWorkflow);
registerWorkflow(createNutritionPlanWorkflow);
registerWorkflow(updateGoalWorkflow);

const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });

/** User-facing text when the shared paid-generation budget refused (or could not evaluate) a chat-initiated
 * nutrition generation; null for any other error so the caller rethrows it. Truthful: nothing was queued. */
/** Id of the newest persisted conversation turn in this session ("none" if there is none): the server-side turn ordering used to tell a retry from a new request. */
async function previousTurnId(userId: string, sessionId: string): Promise<string> {
  const last = await prisma.conversation.findFirst({ where: { userId, sessionId }, orderBy: { createdAt: "desc" }, select: { id: true } });
  return last?.id ?? "none";
}

/**
 * Operation key for a chat-initiated nutrition generation.
 *  - With a client request id (current web client): `chat:req:<id>`. One user action names exactly one generation, the id
 *    is fixed before the request is sent and survives response persistence, a lost response, a server restart and any
 *    later turn. Reusing it with different parameters is refused by the operation fingerprint.
 *  - Without one (legacy clients): the weaker derivation from the newest PERSISTED turn + exact params. It dedupes a
 *    retry that happens BEFORE the turn is persisted, but a retry AFTER persistence is indistinguishable from a new
 *    request and starts a new charged operation. Not claimed as full idempotency.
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
/** Operation key for a chat-initiated AI workout generation (same contract as nutritionGenerationKey). */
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

/** Queues the REAL AI workout generation (the same worker POST /plans/workout/generate uses). Returns the Plan/job ids. */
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
// Mutable dependency object — ESM named imports can't be reassigned, so
// tests stub fitnessAgentDeps.tools.* / .extractFoodSubstitutionIntent
// directly rather than mocking the module.
export const fitnessAgentDeps = { tools: fitnessAgentTools, extractFoodSubstitutionIntent, extractMealLogIntent, profileExtractor, narrateRecommendations, narrateProgramRecommendations };

/**
 * Generates a roadmap draft under the chat's TIME CONTRACT (roadmap-timeframe.ts; audit BDG-18: this used to be a hard-coded 16 weeks).
 * The generator only receives the length as a prompt hint, so the draft's REAL total is measured afterwards: when the user asked for a
 * specific length and the draft misses it, ONE corrective retry states the requirement; the closer draft is kept and the caller
 * discloses any remaining difference (the reply never claims a length the draft does not have).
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

// Shared by proposePlanBundle (initial draft) and tryReviseRoadmapDraft
// (revised draft) so the confirmation card is built identically either way
// — a revision is never a second, differently-shaped preview.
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

/** Profile/onboarding field names as the user knows them (fitness-service bootstrap missingFields). */
const PROFILE_FIELD_LABEL_VI: Record<string, string> = {
  activityLevel: "mức độ vận động", age: "tuổi", gender: "giới tính", heightCm: "chiều cao", weightKg: "cân nặng",
  currentWeight: "cân nặng", goal: "mục tiêu", experienceLevel: "trình độ tập", dateOfBirth: "ngày sinh",
};

type NutritionPreview = { status: "ACTIVE_GOAL" | "COMPUTED"; calories: number; protein: number; carbs: number; fat: number } | null;
/** An ACTIVE training cycle that belongs to no roadmap ("legacy") — fitness-service refuses to activate a roadmap phase while one
 * exists. The card names it and confirming closes it (completeCycle: history + assessment kept) before the roadmap starts. */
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
            // the stored draft carries plannedStartAt/plannedEndAt (not the generator's plannedDurationWeeks)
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
      // The numbers confirming will actually write (same engine as the bundle's bootstrapNutrition: /nutrition/target-preview —
      // an existing ACTIVE goal is kept, otherwise the deterministic onboarding prescription). Shown so the user knows what
      // "(3) tạo mục tiêu dinh dưỡng" means before confirming (2026-11-09).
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

// CREATE_WORKOUT_PLAN (docs/standalone-workout-workflow-design.md) — reuses
// the EXACT SAME deterministic pipeline SAVE_GENERATED_PLAN already trusts
// (intentRouter -> inputParser -> recommendationEngine ->
// searchExerciseByName) via a new caller, not a new generation mechanism.
// The one genuinely new piece is this bounded, deterministic session-length
// trim — recommendation_engine.ts never consumes duration at all, so a
// `sessionMinutes` slot would otherwise be silently ignored.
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

/** Resolves a deterministic recommendation_engine.ts draft into a
 * persistable weeklySchedule, mirroring proposeSaveGeneratedPlan's own
 * exercise-name -> canonical Exercise.id resolution (never a raw string
 * reaches the returned schedule — an unmatched exercise is dropped, never
 * persisted as text). The synthesized Vietnamese question is fed through
 * the SAME intentRouter/inputParser the existing chat path already uses
 * (intentRouter's diacritic-aware regex is what actually matters for
 * routing — see proposeSaveGeneratedPlan's own comment on this), never a
 * second, parallel routing/generation implementation. */
// M7 (AI Coach product remediation): the preview's weekday labels and the
// dates fitness-service actually schedules must be the SAME thing. The
// import endpoint pairs `selectedWeekdays[i]` (JS getUTCDay: 0=Sunday..6)
// with the i-th program day; without it, it lays days on consecutive dates
// from the start date (Mon/Wed/Fri shown -> Fri/Sat/Sun saved).
const weekdayLabel = (w: number) => (w === 0 ? "Chủ nhật" : `Thứ ${w + 1}`);
const weekOrder = (w: number) => (w + 6) % 7; // Monday first, Sunday last
function parseLabelWeekday(label: string): number | null {
  const m = normalizeAgentText(label).match(/^(?:thu\s*([2-7])|chu nhat|cn)\b/);
  if (!m) return null;
  return m[1] ? Number(m[1]) - 1 : 0;
}
const DEFAULT_WEEKDAY_SPREAD: Record<number, number[]> = { 1: [1], 2: [1, 4], 3: [1, 3, 5], 4: [1, 2, 4, 5], 5: [1, 2, 3, 4, 5], 6: [1, 2, 3, 4, 5, 6], 7: [1, 2, 3, 4, 5, 6, 0] };
/** Agent/profile day numbering is 1=Mon..7=Sun; import/JS is 0=Sun..6. */
const agentDaysToWeekdays = (days: unknown): number[] | undefined =>
  Array.isArray(days) && days.length ? days.map((d: number) => (d === 7 ? 0 : d)) : undefined;

function resolveSelectedWeekdays(schedule: any[], preferred?: number[]): number[] {
  const n = schedule.length;
  if (preferred && preferred.length === n && new Set(preferred).size === n) return [...preferred].sort((a, b) => weekOrder(a) - weekOrder(b));
  const parsed = schedule.map((d: any) => parseLabelWeekday(d.day));
  if (parsed.every((w) => w !== null) && new Set(parsed).size === n) return parsed as number[];
  return DEFAULT_WEEKDAY_SPREAD[n] ?? DEFAULT_WEEKDAY_SPREAD[7].slice(0, n);
}
/** Rewrites each day's leading weekday label so what the user reads is what will be scheduled. */
function applyWeekdayLabels(schedule: any[], weekdays: number[]): any[] {
  return schedule.map((d: any, i: number) => ({
    ...d, day: `${weekdayLabel(weekdays[i])} ${String(d.day).replace(/^(?:Thứ\s*\d|Chủ nhật|CN)\s*/i, "").trim()}`.trim(),
  }));
}
// Phase 3 Batch 2 (docs/ai-product/phase3-batch2-unified-turn.md) — diagnostic-only structured
// trace of the canonical turn understanding. Never raw message text, never full entity values
// (same discipline as the existing ci_global_trace/ci_v2_turn events). Wrapped so a logging bug
// can never affect the real turn — this function itself has no authority over anything.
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
    // diagnostic only
  }
}
// Phase 3 Batch 3 — diagnostic-only, same discipline as logTurnUnderstanding above: no raw
// message text, no entity values. Logged for EVERY MULTI turn regardless of feature-flag state
// (shadow observability by default), never read back by anything downstream.
function logBoundedTurnPlan(correlationId: string | undefined, identity: AgentIdentity, sessionId: string, plan: BoundedTurnPlan): void {
  try {
    logger.info({
      correlationId, userId: identity.userId, sessionId,
      compositionType: plan.compositionType, readCount: plan.reads.length, hasRecommendation: !!plan.recommendation,
      supported: plan.supported, reasonUnsupported: plan.reasonUnsupported, handledBy: plan.handledBy,
    }, "bounded_turn_plan");
  } catch {
    // diagnostic only
  }
}
const todayHcm = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date());
/** Same rule as fitness-service nextDateForWeekday(start, weekday, 0). */
function firstDateForWeekday(startDate: string, weekday: number): string {
  const d = new Date(`${startDate}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + ((weekday - d.getUTCDay() + 7) % 7));
  return d.toISOString().slice(0, 10);
}

// Phase 2 (docs/research/workout-plan-bpm, FR09/EX03/AC25/AC09) — closes the
// named gap "equipment compatibility is checked too late": the only
// equipment-aware step before this ran on free-text profile strings against a
// hardcoded name dictionary (recommendation_engine.ts's filterExercisesByEquipment),
// before any canonical exerciseId existed. This re-checks the RESOLVED draft
// against the user's REAL UserEquipment rows, via the exact same
// planEquipmentValidatorService.validate fitness-service already runs at
// confirm time (validateAiPlanExerciseEquipment) — reused, not reinvented —
// and repairs violations with the exact same substitution service the "Đổi
// bài tập" UI already uses. Confirm-time validation is untouched and remains
// the hard backstop (defense in depth, not a replacement).
async function applyEquipmentFiltering(identity: AgentIdentity, weeklySchedule: any[]): Promise<{
  weeklySchedule: any[]; equipmentSubstitutedCount: number; equipmentDroppedCount: number; equipmentValidationUnavailable: boolean;
}> {
  if (!weeklySchedule.length) return { weeklySchedule, equipmentSubstitutedCount: 0, equipmentDroppedCount: 0, equipmentValidationUnavailable: false };
  let validation: { valid: boolean; violations: Array<{ exerciseId: string }>; skippedNoUserEquipment: boolean } | null = null;
  try {
    validation = await fitnessAgentDeps.tools.validatePlanEquipment(identity, weeklySchedule);
  } catch {
    // Downstream (confirm-time) validation is still the hard backstop for
    // PERSISTENCE — a failed draft-time check here can never cause an unsafe
    // save. But it must not be presented to the user as "checked, no
    // issues" either (N4) — equipmentValidationUnavailable lets the caller
    // add a truthful, non-blocking warning (the same disclosed-gap pattern
    // workoutSafetyWarnings already uses), not silently claim compatibility.
    return { weeklySchedule, equipmentSubstitutedCount: 0, equipmentDroppedCount: 0, equipmentValidationUnavailable: true };
  }
  if (!validation || validation.valid || validation.skippedNoUserEquipment || !validation.violations.length) {
    return { weeklySchedule, equipmentSubstitutedCount: 0, equipmentDroppedCount: 0, equipmentValidationUnavailable: false };
  }
  const violatingIds = new Set(validation.violations.map((v) => v.exerciseId));
  let equipmentSubstitutedCount = 0;
  let equipmentDroppedCount = 0;
  const updatedDays = await Promise.all(weeklySchedule.map(async (day: any) => {
    // Tracks every exerciseId already present in THIS day (original +
    // substitutes already chosen earlier in this same loop) so a repair
    // never introduces a duplicate exercise into one day.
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
  // No reusable injury/experience-level validator exists for AI-GENERATED
  // workout plans today (only for TEMPLATE SELECTION — see
  // agent-program.service.ts's own candidates() gate); this mirrors
  // roadmap-draft.service.ts's own soft-warning treatment of the exact same
  // signal rather than inventing a second, competing safety mechanism.
  // Never a hard block — a disclosed gap, not silently ignored.
  const warnings: string[] = [];
  if (profile.safetyScreeningStatus === "FOLLOW_UP_SUGGESTED") {
    warnings.push("Hồ sơ của bạn có gợi ý cần theo dõi thêm về sức khỏe — cân nhắc tham khảo ý kiến chuyên gia trước khi tăng cường độ tập.");
  }
  // M5: profileExtractor maps UserProfile.injuries to profile.training.injuries
  // (profile_extractor.ts) — there is no top-level profile.injuries.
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
    // firstDate = the first calendar date this day will actually be
    // scheduled on (same nextDateForWeekday rule as the import endpoint).
    days: payload.weeklySchedule.map((d: any, i: number) => ({ day: d.day, goal: d.goal, firstDate: weekdays && weekdays.length === payload.weeklySchedule.length ? firstDateForWeekday(start, weekdays[i]) : null, exercises: previewExercises(d.exercises) })),
    warnings: extraWarnings,
    exclusions: payload.exclusions ?? [],
    expiresAt: expiresAt.toISOString(),
    note: "Bạn có thể yêu cầu chỉnh sửa trực tiếp trong đoạn chat (ví dụ \"Đổi squat\", \"Tôi không có máy cable\", \"Buổi tập ngắn xuống 45 phút\", \"Tôi tập được thứ 3, 5, 7\") trước khi lưu. Xác nhận sẽ lưu lịch tập này vào hệ thống, thay thế lịch chưa hoàn thành hiện tại.",
  };
}

// Small, local keyword extractor for exercise-name-targeted revisions
// ("Đổi squat.", "Tôi không muốn deadlift.", "Tôi không có máy cable.") —
// strips carrier phrasing, leaving whatever noun the user actually named,
// matched by substring against the CURRENT draft's own resolved exercise
// names (never against arbitrary catalog text) in
// tryReviseWorkoutPlanDraft. Deliberately simple/bounded rather than an
// LLM extractor — same "deterministic first" precedent as slot-values.ts.
/**
 * A swap request about FOOD (dish, meal, menu, ingredient) with no exercise cue. Folded text. Used only to keep the
 * exercise-swap guard off food turns; an ambiguous turn that names an exercise stays in the exercise domain.
 */
export function isFoodDomainSwap(message: string): boolean {
  const s = normalizeAgentText(message);
  const food = /\b(?:mon(?: an)?|thuc an|do an|thuc don|bua(?: sang| trua| toi| phu)?|com|bun|pho|mien|chao|xoi|banh mi|uc ga|thit|ca hoi|ca|trung|sua|rau|trai cay|hoa qua|yen mach|khoai|dau phu|dau hu|nuoc ep)\b/.test(s);
  const exercise = /\b(?:bai(?: tap)?|squat|deadlift|press|curl|row|lunge|plank|push ?up|pull ?up|chong day|keo xa|hip thrust|bench|ta don|ta don|ta dong|ta|may|cable|giao an|lich tap|buoi tap)\b/.test(s);
  return food && !exercise;
}

export function extractExerciseRevisionKeyword(rawMessage: string): string | null {
  // M6: longest carrier phrases FIRST — the old single alternation
  // (`khong|khong the|khong co|khong muon`) let the shorter "khong" win, so
  // "co"/"muon" survived as the extracted keyword.
  const s = normalizeAgentText(rawMessage)
    .replace(/[.,!?]/g, " ")
    .replace(/\bkhong\s+(?:co|muon|thich|can|dung|the|tap|choi)\b/g, " ")
    .replace(/\b(?:khong|tranh|kieng|bo|doi|thay the|thay|loai bo|loai|xoa|hay|xin|giup|nhe|nha|di|voi)\b/g, " ")
    .replace(/\b(?:toi|ban|minh|hien|dang)\b/g, " ")
    .replace(/\b(?:thiet bi|dung cu|may|bai tap|bai|cai|nay|do|ay|kia|ke hoach|chuong trinh|lich tap|buoi tap|lich)\b/g, " ")
    // "bang" ("thay X bằng Y" = "replace X with Y") is a connector, never
    // part of the exercise name itself — without stripping it, a real,
    // legitimate substitution like "thay thế bằng Single Arm Cable Row"
    // left "bang single arm cable row" (5 words), tripping the word-count
    // safety net below for a perfectly valid request.
    .replace(/\bbang\b/g, " ")
    // 2026-10-23 real bug: "hãy cập nhật cho toàn bộ lịch tập" (an
    // instruction this function has no handler for, not an exercise
    // exclusion at all) survived every filter above and was returned
    // whole as the "keyword" — the caller then confidently told the user
    // it would "avoid cap nhat cho toan lich tap" in their workout, a
    // nonsensical, confusing answer (confirmed live). These are common
    // instruction/quantifier words that are never themselves part of a
    // real exercise name, stripped for the same reason "doi"/"thay" above
    // already are.
    .replace(/\b(?:cap nhat|toan bo|toan|tat ca|sua|chinh sua|chinh|lam lai|tao lai|lai|cho)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length < 3) return null;
  // The schedule/plan ITSELF is never a valid exercise-exclusion target —
  // "lịch tập", "kế hoạch", "chương trình" are what the user is editing,
  // not what they want excluded from it. Without this, an instruction
  // this function doesn't understand ("cập nhật cho toàn bộ lịch tập")
  // can still bottom out at exactly these leftover meta-words after every
  // stop-word strip above, short enough to slip past the word-count cap
  // below (confirmed live: stripped to "lịch tập").
  if (/^(?:lich|lich tap|buoi tap|ke hoach|chuong trinh|tap)$/.test(s)) return null;
  // A real exercise name referenced in chat is short ("deadlift", "cable
  // row", "single arm cable row") — never a long leftover instructional
  // sentence. Capping word count is a general safety net (not just the
  // specific phrase above): when this many words survive every known
  // stop-word strip, the message is almost certainly something this
  // function was never meant to handle, and the caller should say "I
  // don't understand" via its normal fallback dispatch rather than this
  // function confidently inventing an exercise-exclusion interpretation.
  if (s.split(" ").length > 4) return null;
  return s;
}

const exerciseTokens = (name: string) => normalizeAgentText(name).split(/[^a-z0-9]+/).filter(Boolean).map((t) => t.replace(/s$/, ""));
/** Whole-token match (every keyword token is a token of the exercise name):
 * "deadlift" matches BOTH "Deadlift" and "Romanian Deadlift"; "cable" matches
 * every cable exercise; "squat" never matches an unrelated substring. */
function exerciseMatchesKeyword(name: string, keyword: string): boolean {
  const have = new Set(exerciseTokens(name));
  const want = exerciseTokens(keyword);
  return want.length > 0 && want.every((t) => have.has(t));
}
const violatesAnyExclusion = (name: string, exclusions: string[]) => exclusions.some((k) => exerciseMatchesKeyword(name, k));

/** Finds a substitute that does not itself hit an active exclusion (e.g. a
 * "no cable" request must not be answered with another cable exercise). */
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

// Reuses intentRouter's own Vietnamese muscle-group keyword matching
// (inferMuscleGroup) rather than a second, competing keyword map — this
// table only connects that ALREADY-COMPUTED hint to the deterministic
// engine's own day/goal labels (e.g. "Thứ 4 (Legs A)" / "Tứ đầu + Gân
// khoeo + Mông + Bắp chân"), which recommendation_engine.ts hardcodes and
// nothing upstream otherwise maps.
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

// CREATE_NUTRITION_PLAN (docs/standalone-nutrition-workflow-design.md) —
// reuses the SAME REST pipeline the nutrition wizard already trusts
// (conversationService.queueNutritionPlanGeneration -> BullMQ job ->
// conversationRepository.findNutritionPlanById -> requestService("fitness",
// "/nutrition/from-ai-plan")), called as plain in-process functions since
// this workflow lives in the SAME service as those functions — no HTTP
// round-trip to itself. The one real architectural wrinkle: generation is
// an async job (unlike CREATE_WORKOUT_PLAN's synchronous generator), so the
// draft's "GENERATING -> PREVIEW" lifecycle is tracked entirely in the
// FitnessAgentAction's own payload, polled on the user's NEXT turn — no
// change to the orchestrator's state machine.
//
// Real, disclosed gap found while auditing the REST "adjust" endpoint
// (plan.controller.ts::adjustNutritionPlan): it passes the user's
// adjustment text as `notes`, but NutritionPlanJobDataSchema
// (nutrition.processor.ts) has no `notes` field at all — that text is
// silently dropped before it ever reaches the LLM prompt. This chat
// revision loop does NOT reuse that broken `notes` path; every extracted
// constraint below is routed through `restrictions` instead, which
// nutrition.processor.ts genuinely renders into the prompt as "Hạn chế bắt
// buộc: ...". See docs/standalone-nutrition-workflow-audit.md.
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
  // Idempotency record of the LAST applied revision (set only when the client sent a request id): lets a replay of that exact
  // request be recognised BEFORE any relative instruction ("more meals") is re-applied to the already revised state.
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

/** M3: the calorie/macro target is NEVER chosen by this chat layer or by the
 * LLM. It is the user's ACTIVE NutritionGoal when one exists, else the same
 * deterministic initial prescription onboarding computes (fitness-service
 * resolveNutritionTargetForUser). Missing profile data -> ask, never fall back
 * to the processor's generic 2200 kcal / 30-45-25 defaults. */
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

/** Builds/re-validates queueNutritionPlanGeneration params through the SAME zod
 * schema the real POST /plans/nutrition/generate route validates against.
 * If an optional body-stat value is out of the schema's bounds it is dropped,
 * but the authoritative target and enforced exclusions are NEVER dropped —
 * if those fail validation the caller must not generate. */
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

/** An EXECUTING claim older than this is treated as a crashed request and may be reclaimed. */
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
 * The real retrieval -> score (unmodified scorePT/scoreTrainingProgramV2) -> narrate -> persist-new-
 * fitnessRecommendation-row pipeline. Factored out of tryTurnUnguarded's own PT/PROGRAM dispatch
 * (Phase 3 Batch 4 — docs/ai-product/phase3-batch4-conversational-revision.md) so the new revision
 * module (services/revision/pt-program-revision.ts) can call the EXACT same pipeline for a candidate-
 * exclusion/constraint-refinement follow-up, instead of a second implementation. The original call
 * site (below) passes excludeIds=[] by default — zero behavior change for every existing caller.
 */
async function buildAndPersistRecommendation(
  identity: AgentIdentity, sessionId: string, effectiveKind: "PT" | "PROGRAM",
  preferences: AgentPreferences, context: { profile: any; coach: any }, excludeIds: string[] = [],
): Promise<{ answer: string; blocks: AgentBlock[] }> {
  const evidence = fitnessAgentDeps.tools.getScientificEvidence(preferences.goal!);
  const recommendationId = randomUUID();
  let block: AgentBlock;
  let historyAuditId: string | null = null;
  const excluded = new Set(excludeIds);
  if (effectiveKind === "PT") {
    const retrieval = await fitnessAgentDeps.tools.findPTCandidates(identity, preferences);
    historyAuditId = retrieval.historyAuditId;
    const ranked = retrieval.candidates
      .filter(pt => !excluded.has(pt.id))
      .map(pt => ({ pt, compatibility: scorePT(pt, preferences) }))
      .sort((a, b) => b.compatibility.total - a.compatibility.total || a.pt.id.localeCompare(b.pt.id))
      .slice(0, 5);
    // Recommendation Narrator (docs/ai-agent-system-target-architecture.md
    // §3/§6) — the ONE new LLM capability in this flow. It never re-ranks
    // or re-scores `ranked` above; it only explains it. Never allowed to
    // break the recommendation itself: any failure (timeout, disabled,
    // validation rejection) degrades to the original static why[] strings
    // per-candidate, never a thrown error or an empty result.
    // Image -> GoalContext -> Recommendation loop closure (docs/
    // ai-agent-implementation-report.md's own named gap, closed
    // 2026-09-14): context.profile.goalIntent is the confirmed
    // GoalIntentSchema-shaped object from the goal-image/text-goal flow
    // (fitness-goal-vision.service.ts -> POST /profile/agent/goal),
    // already flowing through getUserFitnessContext() via HTTP
    // passthrough but never read until now. Only categorical fields are
    // extracted (extractGoalIntentGrounding) — never anything numeric —
    // and it informs narration only, never scorePT's ranking formula.
    const goalIntent = extractGoalIntentGrounding((context.profile as { goalIntent?: unknown }).goalIntent);
    const narrationResult = await fitnessAgentDeps.narrateRecommendations(
      ranked.map(r => ({ candidate: r.pt, compatibility: r.compatibility, history: r.pt.history })),
      evidence,
      { userId: identity.userId, goalIntent },
    ).catch(err => {
      logger.warn({ err: (err as Error)?.message, userId: identity.userId }, "[fitness-agent] recommendation narration failed; using static why[] fallback");
      return { narrations: [], usedFallback: true };
    });
    // Observability (docs/ai-agent-system-target-architecture.md §7):
    // narrationUsed/narrationFallbackCount/historicalCohortsAvailable let
    // an evaluator (or the eval suite) distinguish "narration ran and
    // passed validation" from "silently fell back to templates" without
    // needing a live LLM to reproduce the run — same log-line discipline
    // as the rest of this file's structured logger.warn calls.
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
      return {
        ...pt, compatibility,
        why: narration ? [narration.summary, ...narration.strengths] : [
          "Chuyên môn phù hợp mục tiêu đã chọn", "Có lịch trống và gói trong giới hạn ngân sách",
          pt.history.note,
        ],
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
        why: narration ? [narration.summary, ...narration.strengths] : [
          "Mục tiêu, trình độ, thiết bị và số ngày phù hợp với dữ liệu hồ sơ hiện tại.",
          "Thời lượng ước tính nằm trong giới hạn bạn đã đưa ra.",
          "Chưa có cohort kết quả đủ tin cậy cho từng template chương trình; điểm này không phải dự đoán kết quả cá nhân.",
        ],
        narration,
        history: {
          count: 0,
          note: "No sufficiently grounded program-template outcome cohort is available yet.",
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
      trainingSummary: { ...context.coach.training_summary }, nutritionSummary: { ...context.coach.nutrition_summary } },
    candidateIds: candidates.map(c => c.id), scoringVersion: effectiveKind === "PT" ? FITNESS_SCORING.version : PROGRAM_SCORING_V2.version,
    similarityVersion: FITNESS_SCORING.similarityVersion, evidenceIds: evidence.map(e => e.id), historicalJourneyIds: [], result: block as any,
  } });
  return { answer: candidates.length
    ? "Đây là các lựa chọn phù hợp từ dữ liệu Gymini. Compatibility Score là điểm phù hợp, không phải xác suất thành công. Mở từng thẻ để xem lý do và nguồn bằng chứng."
    : "Chưa có lựa chọn phù hợp với đúng các điều kiện hiện tại. Bạn có thể nới ngân sách, đổi lịch hoặc hình thức tập rồi thử lại, hoặc xem toàn bộ huấn luyện viên tại mục **Huấn luyện viên** của ứng dụng (/client/coaches) để tự so sánh.", blocks: [block] };
}

export const fitnessAgent = {
  /**
   * The agent-turn boundary. A user with no profile row makes the profile read fail with a well-formed 422 ("Complete your profile first") —
   * a KNOWN condition that must become guidance in the chat, not an HTTP 500. Only classified profile conditions are converted (and only into
   * text: no write, no profile creation, no workflow); authorization and unexpected failures are rethrown so they stay real errors.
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
    // Conversational AI Coach workflow orchestration — checked BEFORE the
    // existing intent dispatch below (docs/conversational-ai-coach-
    // workflow-design.md §Expected-slot priority): a reply to a pending
    // slot question ("72 kg") often has no recognizable intent.kind of its
    // own at all, so this MUST run ahead of the `!intent.kind` branch, not
    // after it. ownSession() moved here (was previously only checked for
    // recognized intents) so a workflow-continuation turn is never
    // processed against a session id the caller doesn't actually own.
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
    // The user's REAL first/next session, "how do I do <exercise>", and "can I train at home without equipment" are answered from their draft /
    // schedule / the exercise library — never from an invented workout.
    const guidance = await tryFirstSessionGuidance(question, identity, sessionId, fitnessAgentDeps.tools)
      ?? await tryHomeNoEquipmentAnswer(question, identity, fitnessAgentDeps.tools)
      ?? await tryExerciseHowTo(question, identity, fitnessAgentDeps.tools)
      ?? await tryDishAdditionAnalysis(question, identity, fitnessAgentDeps.tools);
    if (guidance) return guidance;
    // A brand-new user asking where to start gets the starter guide (profile-aware, deterministic), not the "today's schedule" reader.
    if (isBeginnerStartQuestion(question)) {
      let profile: { goal?: string | null } | null = null;
      try { profile = (await fitnessAgentDeps.tools.getUserFitnessContext(identity)).profile as { goal?: string | null }; } catch { /* generic guide */ }
      return { answer: buildBeginnerStartAnswer(profile), blocks: [] };
    }
    // Final remediation M1: nutritionConstraints is an ACCUMULATING set, but the
    // (signed-off) orchestrator never overwrites an already-known slot — so a
    // constraint stated in a middle turn would be lost. Merge it into the
    // active workflow's stored set here (product layer), BEFORE the generic
    // slot handling, which then continues untouched.
    const accumulated = await this.accumulateNutritionWorkflowConstraints(question, identity, sessionId, intent.kind);
    if (accumulated) return accumulated;
    // "Vì sao PT thứ nhất phù hợp?" is a question ABOUT the recommendation already shown, not a new search: without this it
    // matched the PT intent and restarted the FIND_PT workflow (asking for days/budget again). Answered from the stored
    // recommendation only (deterministic why-strings + score), never by the LLM.
    const explained = await this.tryExplainRecommendation(question, identity, sessionId);
    if (explained) return explained;
    // CI-V2 GLOBAL coverage (flag CONVERSATIONAL_INTELLIGENCE_V2=on): understand what the turn WANTS before any workflow/RAG routing —
    // authoritative READs, standalone recommendations, goal-change PROPOSALS, and side questions that must not destroy a waiting workflow.
    let intentKindOverride: string | null = null;
    let loggedTurnUnderstanding = false;
    if (ciMode() === "on") {
      const g = await runGlobalTurn(question, identity, sessionId, intent.kind, {
        getUserFitnessContext: fitnessAgentDeps.tools.getUserFitnessContext, updateProfileFields: fitnessAgentDeps.tools.updateProfileFields,
      }, correlationId, isLikelyFoodSubstitutionMessage(question) || isLikelyMealLogMessage(question));
      if (g) {
        // "typed LLM fallback" is the exact reason string llm-route.ts's own accepted result
        // carries (global/llm-route.ts) — reused as the signal, not a new call to find out.
        logTurnUnderstanding(correlationId, identity, sessionId, fromGlobalRouteResult(g.route, { llmInvoked: g.route.reason === "typed LLM fallback" }));
        loggedTurnUnderstanding = true;
        // Phase 3 Batch 3 (docs/ai-product/phase3-batch3-multi-intent.md) — bounded multi-intent.
        // Always planned+logged for observability (shadow mode default); the executor only ever
        // RUNS when GYMINI_UNIFIED_AI_COACH="on", and only overrides g.result for the one real
        // gap it covers (READ + RECOMMEND(PT/PROGRAM)) — every other composition is untouched,
        // still answered entirely by the existing MULTI composer above.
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
    // workflowResult is either null (no workflow involved this turn) or the
    // RESUME_SENTINEL (every required slot just became known/confirmed).
    // On a genuine resume, the CURRENT message (e.g. a bare "72 kg" or
    // "Xác nhận cập nhật" reply) almost never carries a recognizable
    // intent.kind of its own — dispatching on `intent.kind` here would
    // silently drop the resume (a real bug caught while writing this
    // module's own E2E test: the resumed roadmap/PT/program generation
    // never ran, the turn just returned null). Dispatch on the just-
    // completed workflow's own gatesIntentKind instead whenever this is a
    // resume; otherwise behave exactly as before.
    const isResuming = workflowResult?.answer === RESUME_SENTINEL;
    const effectiveKind = isResuming ? (workflowResult!.resumeIntentKind ?? null) : (intentKindOverride ?? intent.kind);
    if (effectiveKind === UPDATE_GOAL_INTENT_KIND) {
      const done = workflowResult?.resumeKnownSlots as { goal?: string; targetWeight?: number } | undefined;
      const goalTxt = done?.goal ? ` Mục tiêu: ${GOAL_LABEL[done.goal as Goal] ?? done.goal}${done.targetWeight ? `, cân nặng mục tiêu ${done.targetWeight}kg` : ""}.` : "";
      return { answer: `Đã cập nhật hồ sơ của bạn.${goalTxt}`, blocks: [{ type: "ACTION_RESULT", message: `Đã cập nhật hồ sơ của bạn.${goalTxt}` } as AgentBlock] };
    }
    if (!effectiveKind) {
      if (!isResuming) {
        // ROADMAP_REVISION (docs/conversational-ai-coach-workflow-design.md
        // §Roadmap revision loop) — a free-text message with no other
        // recognized intent, while a CREATE_PLAN_BUNDLE preview is still
        // PENDING for this session, is treated as a revision request on
        // that DRAFT only. Checked first (ahead of substitution/meal-log)
        // because it's gated on real, live server-side state (a genuine
        // pending action), not a keyword guess — the strongest available
        // signal. Never run on a resume turn — the resumed dispatch below
        // already owns this turn.
        // Pending DRAFT routing (roadmap bundle / workout / nutrition) —
        // remediation M4: routePendingDraftTurn picks WHICH draft owns this
        // turn (explicit domain cue > most-recently-touched, non-displaced
        // draft > ask) instead of a fixed first-match order.
        const draftResult = await this.routePendingDraftTurn(question, identity, sessionId);
        if (draftResult) return draftResult;
        // Real Bug D follow-up — a day-only follow-up ("chỉ buổi 2") while a
        // SUBSTITUTE_SAVED_EXERCISE preview is pending narrows that draft.
        // Kept out of routePendingDraftTurn's own DRAFT_KINDS/domain system
        // deliberately: that machinery exists to arbitrate between several
        // CONCURRENT create-roadmap/workout/nutrition drafts, a situation
        // that doesn't apply here (a single-exercise swap draft never
        // competes with those), so a dedicated, narrower check is simpler
        // and safer than extending that system for one more kind.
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
        // Phase 3 Batch 4 (docs/ai-product/phase3-batch4-conversational-revision.md) — conversational
        // revision of the latest PT/PROGRAM recommendation or nutrition target, and the honest
        // permanent-exercise-swap guard, for turns that reach here with no other recognized intent.
        // Flag-gated (default off) — with GYMINI_UNIFIED_AI_COACH off/shadow this block never runs,
        // so the turn falls through to the exact same pre-Batch-4 behavior.
        if (unifiedCoachMode() === "on") {
          const recommendationRevision = await tryReviseRecommendation(question, identity, sessionId, {
            getUserFitnessContext: fitnessAgentDeps.tools.getUserFitnessContext, build: buildAndPersistRecommendation,
          }).catch((err) => { logger.warn({ err: (err as Error)?.message }, "[revision] PT/PROGRAM revision failed"); return null; });
          if (recommendationRevision) return recommendationRevision;
          const nutritionRevision = await tryReviseNutritionTarget(question, identity, { resolveNutritionTarget })
            .catch((err) => { logger.warn({ err: (err as Error)?.message }, "[revision] nutrition revision failed"); return null; });
          if (nutritionRevision) return nutritionRevision;
        }
        // 2026-10-23 real bug, found live: a saved-schedule exercise-swap
        // request ("ngày mai tôi tập gì" → real deterministic answer, then
        // "thay bài X bằng bài Y") had no recognized intent here and fell
        // through all the way to general LLM chat, which fabricated a
        // brand-new, entirely invented weekly table (not the user's real
        // saved exercises) and presented it as if it had actually been
        // applied — nothing was persisted, and most of the shown exercises
        // were not even real substitutions of the real data. This guard
        // already existed and is fully tested (revision-workout-guards.
        // test.ts) but was only reachable behind unifiedCoachMode()="on"
        // above, bundled with two unrelated, separately-scoped revision
        // features (PT/PROGRAM and nutrition-target) this fix does not
        // touch. Pulled out to run unconditionally — it only ever returns
        // an honest "can't permanently change this via chat yet" message
        // or null (never fabricates data), so it's safe regardless of that
        // flag's state, and directly closes the hallucination this task
        // was asked to fix.
        // Real Bug D fix (2026-10-23) — before falling to the honest
        // "can't do this yet" refusal below, actually try the real
        // substitution against the saved schedule. Returns null (not the
        // refusal) only when the message doesn't even parse as a named
        // swap request ("thay X bằng Y") — every case it DOES parse is
        // answered here, truthfully, whether that's a real preview, an
        // ambiguous-match question, or a not-found message, so the old
        // refusal text is never shown for a request this now actually
        // understands.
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
        // Not PT/PROGRAM/SELECT — check for a food-substitution request
        // before falling through to the normal RAG/LLM chat pipeline (see
        // docs/agentic-fitness/01_NUTRITION_AGENT_TOOLS_PLAN.md). Cheap
        // keyword gate first so this doesn't add an LLM call to every
        // unrelated chat message.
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
    // resumeKnownSlots (only set on a workflow resume — see orchestrator.ts)
    // carries FIND_PT/FIND_TRAINING_PROGRAM's own WORKFLOW_ONLY goal/days/
    // sessionMinutes/budgetVnd slots, just resolved via chat this turn but
    // deliberately never written to UserProfile — without this, a resumed
    // PT/PROGRAM search would re-derive preferences from the (unchanged)
    // profile alone and immediately re-ask what the user just answered.
    // Codex Evaluation #1 §16/§40 (extended by docs/conversational-ai-coach-
    // remediation-2.md §7) — resumeKnownSlots.budgetVnd may be the workflow's
    // own "NO_CAP" sentinel (find-pt-program.workflow.ts), never a real
    // AgentPreferences.budgetVnd value. Detected and stripped to `undefined`
    // BEFORE the zod parse below — AgentPreferencesSchema.budgetVnd is a
    // strict positive-number schema and would throw on the raw string.
    // `noBudgetCap` is tracked separately so the requiredness check right
    // below can treat an explicit no-cap answer as satisfied, not as
    // "still missing" (which is what a bare falsy budgetVnd already means).
    const resumeBudget = (workflowResult?.resumeKnownSlots as { budgetVnd?: unknown } | undefined)?.budgetVnd;
    const noBudgetCap = resumeBudget === "NO_CAP";
    // `experienceLevel` (FIND_TRAINING_PROGRAM, GAP-17) is a PROFILE_FACT: by the time the
    // workflow resumes it is already written to the real profile, which is where
    // fitness-service reads it. It is not an AgentPreferences field (strict schema) — drop it.
    const { experienceLevel: _profileFactOnly, ...resumeSlots } = (workflowResult?.resumeKnownSlots ?? {}) as Record<string, unknown>;
    const resumeKnownSlotsForPreferences = noBudgetCap
      ? { ...resumeSlots, budgetVnd: resolveBudgetPreference(resumeBudget as never) }
      : resumeSlots;
    const preferences = AgentPreferencesSchema.parse({
      goal: context.profile.goal ?? undefined, days: context.profile.days.length ? context.profile.days : undefined,
      sessionMinutes: context.profile.sessionMinutes, budgetVnd: context.profile.budgetVnd ?? undefined,
      ...previousPreferences, ...resumeKnownSlotsForPreferences, ...intent.preferences,
    });
    if (!preferences.goal || !preferences.days?.length || (effectiveKind === "PT" && !preferences.budgetVnd && !noBudgetCap)) {
      return { answer: "Để tìm lựa chọn phù hợp, hãy cho biết mục tiêu, các ngày bạn tập được (ví dụ T2-T4-T6), thời lượng mỗi buổi và ngân sách nếu cần PT.", blocks: [] };
    }
    // Phase 3 Batch 4 — exclusions carry forward only from a recommendation of the SAME kind (a PT
    // exclusion must never leak into a PROGRAM search's candidate filter, and vice versa).
    const carriedExcludeIds = previous && previous.type === effectiveKind ? ((previous.contextSnapshot as any)?.excludeIds ?? []) : [];
    return buildAndPersistRecommendation(identity, sessionId, effectiveKind as "PT" | "PROGRAM", preferences, context, carriedExcludeIds);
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
    // Terminal-state invariant (M3): only a PENDING action may execute.
    // CANCELLED is terminal — a stale card / second tab / replay never
    // resurrects it. Checked in the common entry BEFORE any business call.
    if (action.status === "CANCELLED") throw fail("Action is CANCELLED and can no longer be confirmed.", 409);
    if (action.status !== "PENDING" && action.status !== "EXECUTING") throw fail(`Action is ${action.status} and can no longer be confirmed.`, 409);
    if (action.expiresAt < new Date() && action.status === "PENDING") throw fail("Action expired. Refresh the recommendation.", 409);

    // Finalization race closure: confirm and dismiss compete on ONE atomic DB
    // transition, PENDING -> EXECUTING (confirm) / PENDING -> CANCELLED
    // (dismiss), each a single conditional UPDATE. Exactly one wins; the
    // loser re-reads and answers truthfully. Works across processes (the
    // arbiter is the row, not memory) and no DB transaction is held across
    // the business HTTP call: short claim, external call, short finalize.
    let claimed = false;
    if (action.status === "PENDING") {
      claimed = (await prisma.fitnessAgentAction.updateMany({
        where: { id: action.id, userId: identity.userId, status: "PENDING" },
        data: { status: "EXECUTING", result: { executingSince: new Date().toISOString() } },
      })).count === 1;
    } else {
      // EXECUTING: another request owns it. Only a STALE claim (crashed
      // process) may be reclaimed; the downstream sourcePlanId idempotency
      // makes the retry safe. Reclaim is itself a conditional update on the
      // exact stale marker we read, so two reclaimers cannot both win.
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
      // The business write FAILED after we claimed it. Do not record a fake
      // COMPLETED: hand the action back to PENDING so the user can retry (or
      // dismiss) and the stored state agrees with the real outcome.
      await release();
      return outcome.block;
    }
    await prisma.fitnessAgentAction.updateMany({ where: { id: action.id, status: "EXECUTING" }, data: { status: "COMPLETED", result: outcome.block as any } });
    return outcome.block;
  },
  /** The per-kind business branches, run ONLY after the caller holds the
   * atomic EXECUTING claim (see execute()). `retryable` = the business write
   * failed and the claim must be handed back. */
  async runActionBranch(identity: AgentIdentity, action: { id: string; kind: string; sessionId: string; recommendationId: string | null; payload: unknown }): Promise<{ block: AgentBlock; retryable: boolean }> {
    const payload = action.payload as any;
    let block: AgentBlock;
    let retryable = false;
    if (action.kind === "CREATE_PT_CONTRACT_DRAFT") {
      const draft = await fitnessAgentDeps.tools.createPTContractDraft(identity, { ...payload, actionId: action.id });
      // Stable second action ID allows recovery after an upstream success/lost response.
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
      // Three real, independent writes in sequence. Progress of each is stored on the action (`bundleProgress`) as it happens, so a
      // re-confirm after a PARTIAL failure runs ONLY the steps that are not done yet: a roadmap that was already accepted is never
      // accepted twice (acceptRoadmapDraft is not idempotent), an applied workout program and a created nutrition goal are never
      // repeated. Never claim full success on partial failure: every step is reported with what really happened.
      const draft = payload.roadmapDraft as any;
      type BundleProgress = { roadmapId?: string; roadmapActive?: boolean; workoutDone?: boolean; nutritionDone?: boolean; legacyCycleClosed?: boolean };
      const progress: BundleProgress = { ...(payload.bundleProgress ?? {}) };
      const persistProgress = async (extend = false) => {
        await prisma.fitnessAgentAction.update({
          where: { id: action.id },
          data: { payload: { ...payload, bundleProgress: progress } as any, ...(extend ? { expiresAt: new Date(Date.now() + 15 * 60000) } : {}) },
        });
      };
      // `permanent`: retrying cannot change the outcome (e.g. no matching program exists) -> it must not keep the action open.
      const steps: { step: string; ok: boolean; detail?: string; permanent?: boolean }[] = [];
      if (progress.roadmapActive) {
        steps.push({ step: "roadmap", ok: true, detail: "đã tạo từ lần trước" });
      } else {
        try {
          // Only the cycle the card named (payload.legacyCycle) — never whatever happens to be active at confirm time.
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
            // bootstrapNutrition wrote NO NutritionGoal (e.g. activityLevel missing) — never present that as a success.
            // field names in plain Vietnamese (the card used to show "(activityLevel)")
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
      // Something failed that a retry can fix: hand the action back (PENDING, progress kept, window extended) instead of recording a
      // COMPLETED that would strand the missing parts. Permanent failures alone do not keep it open.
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
      // Approval = an AUDITED acknowledgement, nothing more: fitness-service re-verifies the PT -> client relationship NOW and writes the
      // audit row; no message is sent and no client data is touched. The draft text is shown only after that succeeds.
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
          // terminal: the relationship is gone; do not show the client's draft any more
          block = { type: "ACTION_RESULT", message: "Không ghi nhận được việc duyệt: bạn không còn quan hệ huấn luyện đang hiệu lực (ACTIVE) với client này nên mình không hiển thị nội dung đề xuất.", steps: [] };
        } else {
          retryable = true;
          block = { type: "ACTION_RESULT", message: "Chưa ghi nhận được việc duyệt do lỗi hệ thống — bạn thử xác nhận lại sau ít phút.", steps: [] };
        }
      }
    } else if (action.kind === "SAVE_GENERATED_PLAN") {
      // weeklySchedule was already resolved to real exerciseIds at propose
      // time (see proposeSaveGeneratedPlan) — what's confirmed here is
      // exactly what was previewed, no re-generation/re-matching step that
      // could drift from what the user actually saw and agreed to.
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
      // Same persistence boundary as SAVE_GENERATED_PLAN above
      // (importAiPlanToSchedule) — what's confirmed here is exactly what
      // was last previewed/revised (see proposeWorkoutPlan/
      // tryReviseWorkoutPlanDraft), no separate regeneration step that
      // could drift from what the user actually saw and agreed to.
      // importAiPlanToSchedule is idempotent per (userId, sourcePlanId) —
      // a repeated confirm of this same action produces one logical write.
      // An AI draft still GENERATING has no schedule yet: refuse instead of importing an empty plan.
      if (payload.phase === "GENERATING" || !Array.isArray(payload.weeklySchedule) || payload.weeklySchedule.length === 0) {
        throw fail("Lịch tập chưa sẵn sàng để lưu — vui lòng đợi AI tạo xong.", 409);
      }
      try {
        const result = await fitnessAgentDeps.tools.importAiPlanToSchedule(identity, {
          sourcePlanId: action.id, sourcePlanName: "Lịch tập do AI Coach tạo",
          goal: payload.goal ?? "MUSCLE_GAIN", durationWeeks: 8, daysPerWeek: payload.weeklySchedule.length,
          startDate: todayHcm(),
          repeatWeeks: 8, weeklySchedule: payload.weeklySchedule, replaceExisting: true,
          // M7: the reviewed weekday pattern; without it the import lays days
          // on consecutive dates from startDate.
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
      // Real persistence boundary — the SAME fitness-service endpoint
      // POST /plans/:planId/save-to-nutrition itself calls
      // (plan.controller.ts::saveNutritionPlan), invoked directly here
      // since ai-service already has requestService for exactly this.
      // Re-fetches the Plan row fresh (rather than trusting the cached
      // payload.content) so a plan archived/changed between preview and
      // confirm is caught, mirroring the "revalidate before execution"
      // precedent elsewhere in this file.
      if (payload.phase !== "PREVIEW") {
        throw fail("Thực đơn chưa sẵn sàng để lưu — vui lòng đợi tính toán xong.", 409);
      }
      // Revalidate before the write (M3): the plan must still match the
      // authoritative target it was generated against — an accepted cycle
      // adjustment between preview and confirm would otherwise leave a
      // program silently disagreeing with the user's active goal. Fail closed.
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
        // What is saved must be exactly what was previewed.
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
        // advanceRoadmap can 200-OK without changing anything — confirmed
        // live, two distinct no-op reasons with the exact same HTTP
        // response: (1) the phase still has an ACTIVE cycle, or (2) the
        // most recent cycle closed with no COMPLETED CycleAssessment (e.g.
        // too few logged sessions to assess — "insufficient data"), which
        // the real engine treats as BLOCKED_PENDING_REVIEW/no-op rather
        // than an error. Verify the active phase actually changed, and
        // distinguish which of the two no-op reasons applies so the
        // message stays accurate instead of always blaming "still active".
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
      // The ordinary Plan Review API does the real work and the real checks (ACTIVE contract re-verified server-side, version
      // guard, one-open-request-per-plan). The idempotency key is derived from THIS confirmed action, so a retry / double click /
      // lost response replays the same request instead of creating another. Success is reported only when the API says so.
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
        // Transient (network / 5xx): hand the action back to PENDING so the user can retry the SAME confirmation.
        // Definitive refusals (stale plan, contract ended, not your plan): not retryable — a repeat would fail identically.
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
      // Real Bug D fix — the ONLY write this performs is one exerciseId
      // swap per selected day, via the existing, already-validated PATCH
      // /workouts/program-exercises/:id (ownership + validateExerciseIds
      // both re-checked server-side on fitness-service, not trusted from
      // this payload). Nothing else about those rows changes. Each day is
      // independent and idempotent (re-patching the same exerciseId is a
      // no-op), so a partial failure can be safely retried without
      // double-applying the days that already succeeded.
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
  /** Food-substitution path (docs/agentic-fitness/01_NUTRITION_AGENT_TOOLS_
   * PLAN.md) — deliberately does NOT go through prepare()/execute(): LOW
   * risk (free, reversible, nutrient-equivalent, never touches the
   * calorie/macro target), confirmed with the product owner to apply in
   * one turn instead. Returns null (never throws) on anything that isn't
   * clearly a substitution request, so the caller falls through to the
   * normal chat pipeline exactly like an unrecognized PT/PROGRAM/SELECT
   * intent would. */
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
  // "ghi lại tôi vừa ăn phở bò" — same LLM-extracts-MENTIONS-only precedent
  // as trySubstitution above, but goes through propose -> confirm (unlike
  // substitution) since this creates a brand-new log entry rather than
  // adjusting a bounded, already-planned item. The real calories/macros
  // always come from fitnessAgentTools.searchFood (real catalog), never
  // from the LLM extraction itself.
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
  /** Cycle-evaluation-via-chat (docs/agentic-fitness/01_NUTRITION_AGENT_
   * TOOLS_PLAN.md, phase C) — wraps the EXISTING evaluateCycle() verbatim
   * (same call inbody-reassessment.service.ts already reuses; no new
   * decision logic here at all) and formats its already-computed aiSummary/
   * nutritionAiHeadline/nutritionAiExplanation (produced once during
   * evaluateCycle's own ai-service call) into a chat answer — no separate
   * LLM call needed for this formatting step. Read-only from the user's
   * point of view (accepting/rejecting is a separate REVIEW turn), so runs
   * directly without prepare()/confirm(), same as PT_RECOMMENDATIONS. */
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
  /** Accept/reject-via-chat (docs/agentic-fitness/01_NUTRITION_AGENT_TOOLS_
   * PLAN.md, phase D) — wraps the EXISTING accept/reject endpoints
   * verbatim (same real prescription-change logic TrainingCyclePage's own
   * Accept/Reject buttons call). Real prescription change, so — unlike
   * substitution — this keeps the prepare()/confirm()/execute() flow: this
   * method only ever returns an ACTION_CONFIRMATION, never applies
   * anything itself. Never guesses which target (training/nutrition) when
   * both are pending and the message didn't say — asks instead, same rule
   * as trySubstitution's ambiguous-meal handling. */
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
  /** Agent automation — "hãy tạo và gán lộ trình + plan tập + dinh dưỡng vào
   * hệ thống". Everything below is READ-ONLY (a real AI roadmap draft +
   * a real matched workout candidate, both already-existing endpoints
   * GuidedRoadmapWizard.tsx / the program-recommendation flow already call)
   * — nothing is created/activated until the user explicitly confirms via
   * the normal execute()/ACTION_CONFIRMATION flow below, same as every
   * other real write in this file. */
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
    // One ACTIVE roadmap at a time: fitness-service refuses to activate a second one ("Another roadmap is already ACTIVE"),
    // which the user only learned after confirming, as a misleading "lỗi tạm thời". Say it before any card is shown; ending or
    // archiving the current roadmap is a lifecycle decision made on the Journey page, never silently from this card.
    const current = await fitnessAgentDeps.tools.getCurrentRoadmap(identity).catch(() => null);
    if (current?.roadmap) {
      const currentName = typeof (current.roadmap as any).name === "string" ? (current.roadmap as any).name : "hiện tại";
      return {
        answer: `Bạn đang có lộ trình "${currentName}" đang hoạt động, nên mình chưa tạo lộ trình mới được — mỗi lúc chỉ chạy một lộ trình. Nếu muốn đổi hướng, bạn có thể nói "điều chỉnh lộ trình" để mình sửa lộ trình đang chạy, hoặc vào trang Lộ trình để kết thúc/lưu trữ nó rồi nhắn lại "tạo lộ trình mới".`,
        blocks: [],
      };
    }
    const goalType = profile.goal as "WEIGHT_LOSS" | "MUSCLE_GAIN" | "MAINTENANCE" | "ATHLETIC_PERFORMANCE";

    // Time contract: the user's own words (this message, then earlier messages of the conversation, newest first) decide the length;
    // only when they said nothing is the named default used — and the reply says so.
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
      // Top-ranked candidate only — this flow is "create everything with one
      // confirm", not another round of choosing between programs (that's
      // what the existing PROGRAM_RECOMMENDATIONS flow is already for).
      workoutCandidate = programs.programs[0] ?? null;
    } catch (err: any) {
      // Non-fatal: the roadmap + nutrition parts can still be proposed even
      // if no matching workout template exists right now.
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
  /** ROADMAP_REVISION — a free-text message while a CREATE_PLAN_BUNDLE
   * preview is still PENDING for this session (see tryTurn's `!intent.kind`
   * branch). Regenerates the SAME draft-only preview with the user's
   * revision text appended as a `constraints` entry — real, existing,
   * accepted field on generateAiRoadmapDraftSchema (fitness-service) that
   * ai-service's own roadmap-draft prompt already renders as "Ràng buộc
   * khác: ..." (see roadmap-draft.service.ts), so this is not a new
   * capability, just a new caller of one that already influences
   * generation. Never touches the active roadmap — accept/activate only
   * ever happens once, at the existing CREATE_PLAN_BUNDLE confirm step,
   * completely unchanged. Returns null (not an error) when there is no
   * live pending plan-bundle preview to revise, so tryTurn falls through to
   * its normal dispatch for genuinely unrelated messages. */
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
      // Found 2026-11-08 (user's own test in the chat UI): with a bundle draft pending, EVERY statement was treated as a
      // roadmap revision — "thực đơn tôi muốn có cá hồi" regenerated the roadmap ("Mình đã điều chỉnh lộ trình…"). A
      // statement now has to talk about the roadmap (a change verb, its length, a phase or the goal) to revise it.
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
    // The time contract survives a revision: the draft's stored timeframe is kept (never re-hard-coded) unless THIS message changes it.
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
   * Real Bug D fix (2026-10-23) — "thay bài child's pose bằng bài barbell
   * row" against an ALREADY-SAVED active WorkoutProgram. Returns null (not
   * an error) whenever the message doesn't parse as a named swap request
   * at all, so tryTurn falls through to the existing honest-refusal guard
   * for everything this doesn't understand. Every case that DOES parse is
   * answered truthfully here — found-and-previewed, ambiguous, or
   * not-found — never a fabricated table.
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
      // No real WorkoutProgram — but the schedule the user is looking at may be a saved AI plan
      // (workout_schedule_context's "Kế hoạch AI đã lưu" fallback), which has no WorkoutProgramExercise
      // rows to PATCH. Say so honestly instead of the generic "can't change via chat" refusal.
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
  /** "chỉ buổi 2" / "buổi 2 và 3" while a SUBSTITUTE_SAVED_EXERCISE preview
   * is still PENDING — narrows which days the eventual confirm will touch.
   * Returns null (not an error) whenever there's no pending draft of this
   * kind, or the message names no day at all, so an unrelated message
   * never gets silently swallowed by this check. */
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
  // "gán/lưu lịch tập [vừa tạo] vào hệ thống" — the chat "hãy tạo lịch tập"
  // answer is produced by recommendation_engine.ts, a DETERMINISTIC template
  // (pure function of profile+question) that is never persisted anywhere —
  // no WorkoutPlan row, no id. So "save what you just showed me" means:
  // find the question that produced it (Conversation.routeIntent), re-run
  // the exact same deterministic computation to reproduce it byte-for-byte,
  // resolve its free-text exercise names against the real catalog (the
  // template has no exerciseId at all), and only then build a real,
  // importable weeklySchedule. What gets previewed here is exactly what
  // gets created on confirm — no separate regeneration step.
  async proposeSaveGeneratedPlan(identity: AgentIdentity, sessionId: string): Promise<{ answer: string; blocks: AgentBlock[] }> {
    // Collision guard — a natural "lưu/gán lịch tập" phrase matches THIS
    // intent's own regex even while a CREATE_WORKOUT_PLAN preview (a
    // separate, newer draft mechanism — see proposeWorkoutPlan) is still
    // pending for this session; without this, that phrase would silently
    // try to reconstruct a stale recommendation_engine.ts answer instead of
    // the draft the user is actually looking at. Redirect to the real
    // pending draft instead of creating a competing action.
    // Same collision, for a pending SUBSTITUTE_SAVED_EXERCISE preview: "gán vào lịch tập" there means
    // "press the Gán button on that card", never "save a generated plan".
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
    // Resolve every unique exercise name once (not once per occurrence).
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
  // CREATE_WORKOUT_PLAN — "tạo lịch tập cho tôi" (docs/standalone-workout-
  // workflow-design.md). By the time this runs, create-workout-plan.
  // workflow.ts has already resolved daysPerWeek/sessionMinutes (either via
  // resumeKnownSlots, when a workflow row asked for them, or straight from
  // real context otherwise — see contextProfile below, which mirrors that
  // workflow's own readFromContext exactly so there's one source of truth
  // for "already known"). Only the generation itself happens here — the
  // orchestrator never owns domain generation/ranking/writes.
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

    // Real AI path (2026-10-25): the plan is generated by the same worker POST /plans/workout/generate uses — the LLM
    // reads a per-day, equipment-filtered pool of real catalog exercises, personalised from the user's profile, and
    // returns canonical exerciseIds that are validated before storage. Generation is async (~1-2 min), so this turn
    // only queues it and records a GENERATING draft; the next poll-shaped message turns it into the PREVIEW (same
    // lifecycle as the nutrition plan). If the AI is unavailable we fall back to the fixed template below, and say so.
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
        // A retry of an already-persisted request (same operation => same plan) must not leave a second draft for that plan.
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

    // The user's real weekly availability (agent numbering 1=Mon..7=Sun) wins
    // over the engine's hardcoded weekday labels when it matches the day count.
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
  /** CREATE_WORKOUT_PLAN revision loop — a free-text message while a
   * CREATE_WORKOUT_PLAN preview is still PENDING for this session. Modifies
   * the DRAFT only (the action's own payload); no WorkoutProgram/
   * WorkoutSchedule write happens until the existing confirm/execute()
   * flow runs, completely unchanged. Every branch below either regenerates
   * through generateWorkoutDraft (canonical-ID resolution + the session-
   * length trim run again) or edits already-resolved exerciseIds via the
   * real substitution service — a raw exercise NAME never re-enters the
   * payload. Returns null (not an error) when the message isn't a
   * recognized revision, so tryTurn falls through to its normal dispatch. */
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
      // AI-generated drafts (see proposeWorkoutPlan): GENERATING until the worker's Plan row is COMPLETED, then PREVIEW.
      phase?: "GENERATING" | "PREVIEW" | "FAILED"; source?: "AI"; planId?: string; jobId?: string;
      daysPerWeek?: number; exercisesPerDay?: number; preferredWeekdays?: number[] | null;
    };
    const exclusions = payload.exclusions ?? [];
    const bodyPartExclusions = payload.bodyPartExclusions ?? [];
    const s = normalizeAgentText(trimmed);
    const personalization = await fitnessAgentDeps.profileExtractor.extract(identity.userId, identity.authorizationHeader);
    const profile = personalization.profile as any;
    const warnings = workoutSafetyWarnings(profile);

    // ── AI generation lifecycle ────────────────────────────────────────────────────────────────────────────────
    if (payload.phase === "FAILED") return null;
    if (payload.phase === "GENERATING") {
      // Poll only on a poll-shaped message — a GENERATING draft must never swallow an unrelated turn.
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
        // A pending question never outlives the next revision.
        pendingBodyPartDecision: extra.pendingBodyPartDecision,
        lastTouchedAt: new Date().toISOString(),
      };
      await prisma.fitnessAgentAction.update({ where: { id: action.id }, data: { payload: newPayload, expiresAt } });
      return { answer: note, blocks: [buildWorkoutPlanPreviewBlock(action.id, action.risk, expiresAt, newPayload, warnings)] };
    };
    const keepDraft = (answer: string) => ({ answer, blocks: [buildWorkoutPlanPreviewBlock(action.id, action.risk, action.expiresAt, payload, warnings)] });
    // AI-generated drafts cannot be reshaped by the fixed template (it would silently replace the AI's choices), so a
    // revision that changes the plan's SHAPE (more exercises per session, a different number of sessions) asks the AI to
    // generate again; the draft goes back to GENERATING and the next poll-shaped message turns it into the new PREVIEW.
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
        // Re-apply every exclusion already stated in this draft's lifetime.
        const filtered = await substituteMatchingExercises(identity, draft.weeklySchedule, exclusions, exclusions);
        const days = applyWeekdayLabels(filtered.weeklySchedule, draft.selectedWeekdays.slice(0, filtered.weeklySchedule.length));
        current = { ...draft, weeklySchedule: days, selectedWeekdays: draft.selectedWeekdays.slice(0, days.length) };
      }
      // Body-part avoidance ("đau chân") survives regeneration. If the muscle data is unavailable the regenerated draft is NOT
      // returned (an unfiltered draft would silently re-introduce the avoided exercises): an empty schedule is the existing
      // "could not regenerate" outcome every caller already handles.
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

    // Gated on an explicit unit word before ever calling the parsers below
    // — parseSessionsPerWeek's own bare-digit pattern would otherwise
    // misread "45" out of "Buổi tập ngắn xuống 45 phút." as a day-count.
    // 2026-10-23 real bug: "p" is common Vietnamese chat shorthand for
    // "phút" ("120p"), but it's a plain ASCII letter directly adjacent to
    // the digits (both \w, so \b never falls between them) — \b(phut|gio|
    // tieng)\b alone never matched it, so "tăng lên 120p" silently fell
    // through this whole revision loop to general chat, which then
    // fabricated a brand-new, non-persisted, partially-invented schedule
    // instead of actually resizing the draft (confirmed live). Matches
    // ONLY a digit immediately followed by a standalone "p" (never inside
    // a longer word like "tập"/"đẹp", which have no \b before their "p").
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

    // Single-session requests — "Đổi buổi thứ 6 sang thứ 7" (MOVE) and "Thay buổi thứ 7 thành tập chân" (REPLACE focus).
    // They name weekdays but are NOT a selection of training days: letting the branch below read them that way turned a
    // 4-session draft into 2 (move) or 1 (replace) sessions. A move changes exactly one session's weekday; every other
    // session, the session count, the exercises and the exclusions stay as they are.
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

    // Training-weekday change — "Tôi tập được thứ 3, 5, 7." The reviewed
    // weekday pattern is preserved all the way to the import payload
    // (M7) — never reduced to a bare count.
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
            // The avoided body part would leave fewer sessions than requested (or the muscle data was unavailable): keep the draft.
            return keepDraft(`Mình chưa xếp được ${weekdays.length} buổi/tuần vào các ngày đó mà vẫn tránh ${bodyPartExclusions.map((b) => b.part).join(", ")} (lịch tạo lại chỉ còn ${draft.weeklySchedule.length} buổi). Mình giữ nguyên lịch; bạn có thể chọn ít buổi hơn, hoặc nói "hết đau ${bodyPartExclusions[0].part}" nếu không cần tránh nữa.`);
          }
          // Regeneration produced fewer sessions than the chosen days (e.g. the exercise catalog could not be read): say so and keep the
          // draft rather than letting a clear weekday request fall through to generic chat.
          return keepDraft(`Mình chưa tạo lại được lịch ${weekdays.length} buổi/tuần vào ${weekdays.map(weekdayLabel).join(", ")} lúc này (không lấy đủ bài tập từ danh mục). Mình giữ nguyên lịch hiện tại; bạn thử lại sau ít phút nhé.`);
        }
      }
    }

    // Session-length change — "Buổi tập ngắn xuống 45 phút." Re-trims only
    // (day structure doesn't depend on duration), same trim used at
    // proposal time.
    if (mentionsMinutesUnit) {
      const minutesResult = parseMinutes(trimmed);
      if (minutesResult.ok) {
        const retrimmed = payload.weeklySchedule.map((day: any) => trimDayForSessionMinutes(day, minutesResult.value));
        return respond(retrimmed, minutesResult.value, `Mình đã rút gọn buổi tập xuống khoảng ${minutesResult.value} phút.`);
      }
    }

    // Day-count change — regenerates, since day structure genuinely depends
    // on count (unlike the session-minutes case above, a length-only trim
    // wouldn't be correct here).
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

    // Day-intensity reduction — "Ngày chân nhẹ hơn." Reuses intentRouter's
    // own Vietnamese muscle-group keyword matching (never a second,
    // competing keyword map) to find WHICH day, then only reduces sets
    // (never reps/rest — a coarser, safer edit) on that day's exercises.
    if (/\b(nhe hon|nhe di|giam nhe|giam cuong do|it hon)\b/.test(s)) {
      // `s` (already diacritic-stripped) is fed in here, not the raw
      // message — intentRouter's own inferMuscleGroup only .toLowerCase()s
      // its input without stripping diacritics, so raw "chân" would never
      // match its ASCII-only "chan" alternative. Its OTHER patterns (e.g.
      // the routing regex's `l[iị]ch t[aậ]p`-style character classes) also
      // accept the plain-ASCII branch, so normalized input is safe here.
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
      // The keyword also becomes a durable exclusion for the rest of this
      // draft's life (substitutes must not re-introduce it, and later
      // regenerations re-apply it).
      const nextExclusions = [...new Set([...exclusions, keyword])];
      const revised = await substituteMatchingExercises(identity, payload.weeklySchedule, [keyword], nextExclusions);
      if (revised.changedCount > 0 || revised.droppedCount > 0) {
        const parts: string[] = [];
        if (revised.changedCount > 0) parts.push(`đổi ${revised.changedCount} bài`);
        if (revised.droppedCount > 0) parts.push(`bỏ ${revised.droppedCount} bài không tìm được thay thế`);
        // Days may have shrunk (dropped exercises can empty a day) — keep
        // weekdays aligned with the surviving days, in order.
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
  // CREATE_NUTRITION_PLAN — "tạo kế hoạch dinh dưỡng cho tôi". Queues the
  // SAME async BullMQ job POST /plans/nutrition/generate would, and returns
  // immediately with an acknowledgement — the preview itself only appears
  // once tryPollOrReviseNutritionPlanDraft (below) sees the job COMPLETED
  // on a later turn. Constraints = the ones captured from the INITIATING
  // message (resumeKnownSlots.nutritionConstraints, remediation M1) MERGED
  // with any in the current turn's own text — never one replacing the other.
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
      // Identity of this logical request: session + the id of the last PERSISTED turn + exact generation params. No
      // wall clock, no action row. A network retry of the same turn sees the same last-persisted turn (the failed
      // attempt never persisted its own), so it keeps the key even across any time boundary; a deliberate later
      // request follows at least one persisted turn, so it gets a new key even with identical parameters.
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
    // A retry of an already-persisted request (same client request id => same operation => same plan) must not leave a second
    // pending draft pointing at that plan.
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
        // Longer TTL than the 15-minute default elsewhere in this file —
        // generation can itself take ~1-2 minutes, on top of however long
        // the user takes to send their next message.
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
  /** CREATE_NUTRITION_PLAN's multi-turn async lifecycle. Called by
   * routePendingDraftTurn (which decides WHICH pending draft owns a turn —
   * remediation M4) with the chosen action:
   *   a recognized revision (mealsPerDay +/-1 or extracted constraints), in
   *     GENERATING or PREVIEW -> merge constraints (never replace), re-resolve
   *     the authoritative target, re-queue a FRESH full generation;
   *   GENERATING + a poll-shaped message -> poll the real Plan row:
   *     COMPLETED -> exclusion re-check, PREVIEW; FAILED -> cancel + report;
   *   anything else -> null so the turn falls through normally. */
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

    // Replay guard (any relative or absolute revision handled below, not one phrase): if this client request id was already
    // applied to this draft, answer from the stored result and apply NOTHING again: no delta re-application, no charge, no
    // job, no action mutation. The same id with a different instruction is refused. A new instruction has a new id.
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
      // Poll only when the message is poll-shaped — a GENERATING action must
      // never swallow an unrelated turn (M4 failure A).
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
      // Defense in depth: the processor already filters/validates, but a plan
      // that violates a declared exclusion must never be previewed.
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

    // Revision. A restriction we cannot ENFORCE is refused, never silently
    // downgraded to a prompt hint (remediation M2).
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
      // A revision is keyed by (action, last persisted turn, params) and deliberately NOT by the mutable base plan id:
      // a retry after a partial attempt (job queued, action row already advanced) must reuse the same operation.
      const idempotencyKey = await nutritionGenerationKey("revise", identity.userId, sessionId, built.params, action.id);
      queued = await conversationService.queueNutritionPlanGeneration({ userId: identity.userId, ...built.params, idempotencyKey });
    } catch (err) {
      const refusal = generationAdmissionRefusal(err);
      if (!refusal) throw err;
      // Nothing was queued and the action row is untouched, so the existing preview stays valid and retryable.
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
  /** M4 — which pending DRAFT (roadmap bundle / workout / nutrition) owns this
   * turn. Pending FitnessAgentActions are not slot workflows (the signed-off
   * AgentWorkflowSession invariant is untouched); this is selection among
   * already-created drafts:
   *   1. explicit domain cues in the message pick that domain's newest draft;
   *      cues for >1 domain that both have a draft -> ask, never guess;
   *   2. no cue: only the most recently touched draft is eligible, and only
   *      if no OTHER task (PT/program search, another action) happened since
   *      — so a stale draft can't swallow a later unrelated turn;
   *   3. a bare "đổi lại"-style message with >1 domain drafts -> ask. */
  /** No pending draft, but the user asks "xong chưa?" about a draft whose generation just FAILED (already reported once and
   * CANCELLED). REAL HTTP 2026-12-06: every later "Thực đơn xong chưa?" went to the model and came back as the whole
   * nutrition-target block again, poll after poll. Answer the actual state instead. Only a poll-shaped, non-mutating
   * message and only a draft that failed in this session in the last 30 minutes, with no newer draft. */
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
    // No explicit domain cue.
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
  /** Explains ONE candidate of the latest PT/program recommendation shown in this session from its stored, already-validated
   * why-strings and compatibility score. Returns null (normal routing) when the message is not a "why" question about a
   * PT/program, or no recommendation with that candidate exists. */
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
   * PT Copilot step 2 — DRAFTS proposals for ONE client of the PT's own roster and asks the PT to approve (plan §5.3). Nothing is sent to the
   * client and no client data changes, neither now nor on approval: approval only records that the PT accepted the draft (audited by
   * fitness-service, which re-verifies the relationship). Deterministic templates over the roster evidence; no model.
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
  /** PT Copilot roster overview (read-only; no model). Returns null only when the question is not for this handler. */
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
    // X4-T10 fix (docs/conversational-intelligence-x4-t10-final-fix.md), Codex's final sign-off "New Blocking
    // Finding: X4-T10": the prior version fetched `take: 10` rows ordered by `updatedAt desc` and relied on
    // `deriveConfirmationState`'s "any live PENDING/EXECUTING wins" scan over that fetched array — but a still-
    // live action ranked 11th (behind 10 newer terminal rows in the same session) was excluded from the fetched
    // set entirely, so the scan never saw it. This was not a precedence bug (the scan logic itself is correct);
    // it was a VISIBILITY bug — no `take: N` window, however large, can be proven safe, since an adversarial (or
    // just long-lived) session can always accumulate more than N terminal rows.
    //
    // Fixed with two targeted, semantically-scoped queries instead of one windowed one:
    //  1. Any row that is currently LIVE (EXECUTING, or PENDING with expiresAt still in the future) — the WHERE
    //     clause itself bounds this to the small live subset, so no window is needed or possible to exceed.
    //  2. Only when (1) finds nothing, the single most-recently-updated row overall (`findFirst`, inherently
    //     take:1) — correct for "the latest terminal event" regardless of how many other terminal rows exist,
    //     since by definition none of them are live if we reached this branch.
    // This also preserves the event-ordering fix (docs/conversational-intelligence-final-x4-runtime-closure.md):
    // both queries order by `updatedAt`, never `createdAt`. A PENDING row's `updatedAt` is set at creation and
    // never advances merely because its TTL elapses (expiry is computed from `expiresAt` at read time, never
    // persisted) — query 1's `expiresAt: { gt: now }` filter is what correctly excludes a stale-but-still-
    // literally-"PENDING" row from the live set, not an `updatedAt` comparison.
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
    // X4 follow-up (docs/conversational-intelligence-x4-followup-fix.md): FitnessAgentAction and
    // AgentWorkflowSession (e.g. a completed UPDATE_GOAL profile confirmation) are two independent,
    // separately-scoped state sources — merge them by recency so a real, already-saved profile
    // change is never falsely denied just because no action row happens to represent it.
    // X4 event-ordering fix, Defect B (docs/conversational-intelligence-x4-event-ordering-fix.md):
    // `actions[0]` (now newest by updatedAt) is the SAME row whose status determines `actionState` in
    // every non-PENDING/EXECUTING branch of deriveConfirmationState — its `updatedAt` (real last
    // transition time: confirm/cancel/execute) is what must be compared against the profile workflow's
    // own `updatedAt`.
    const profileWorkflow = await workflowStateRepository.findLatestProfileConfirmation(identity.userId, sessionId);
    const state = mergeConfirmationState(actionState, actions[0]?.updatedAt ?? null, profileWorkflow);
    logger.info({ correlationId, userId: identity.userId, sessionId, intent, state, actionState, hasProfileWorkflow: !!profileWorkflow }, "ci_confirmation_boundary");
    return { answer: confirmationBoundaryAnswer(intent, state), blocks: [] };
  },
  /** L1 — "Bỏ qua" on a workout/nutrition preview really cancels the draft
   * (so the UI label is truthful and the draft stops receiving later turns). */
  /** Merges nutrition constraints found in ANY turn of an active, still-
   * collecting CREATE_NUTRITION_PLAN workflow into its stored
   * NutritionConstraintSet (typed merge: dedupe by canonical key, never
   * replace). Does not answer the pending slot — the generic orchestrator does
   * that right after. Returns a result ONLY when the message adds a hard
   * exclusion that cannot be enforced: that is refused immediately and the
   * workflow is cancelled (consistent with the initiating-message policy —
   * nothing is queued and nothing is silently dropped), so the user restates
   * the request without the unsupported clause. */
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
    // NUTRITION_LOG_MEAL (2026-12-06): a meal-log proposal for the wrong food could only wait 15 min to expire — the
    // card's "Để sau" kept it confirmable. "Không ghi" must really cancel it.
    if (action.kind !== "CREATE_WORKOUT_PLAN" && action.kind !== "CREATE_NUTRITION_PLAN" && action.kind !== "PT_CLIENT_ACTION_PROPOSAL" && action.kind !== "NUTRITION_LOG_MEAL") throw fail("Action cannot be dismissed", 400);
    // ONE atomic conditional UPDATE competes with confirm's PENDING -> EXECUTING
    // claim. The response is derived from the state that actually won, never
    // from what was requested: dismiss must not say "nothing was saved" when
    // confirmation already owns (or finished) the write.
    const won = (await prisma.fitnessAgentAction.updateMany({
      where: { id: action.id, userId: identity.userId, status: "PENDING" },
      data: { status: "CANCELLED" },
    })).count === 1;
    if (won && action.kind === "PT_CLIENT_ACTION_PROPOSAL") {
      // best effort audit of the dismissal; a failure never blocks the PT from dismissing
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
  // Roadmap management via chat, for an EXISTING roadmap. Read-only status
  // check answers directly (no confirm needed, same as the workout-schedule
  // lookup elsewhere); advance/rebuild/archive all go through the same
  // propose -> ACTION_CONFIRMATION -> execute() flow as every other real
  // write in this file.
  async answerRoadmapStatus(identity: AgentIdentity): Promise<{ answer: string; blocks: AgentBlock[] }> {
    // Response shape confirmed live: { roadmap, phases, activePhase,
    // activeCycle, ... } — phases/activePhase/activeCycle are siblings of
    // roadmap, not nested inside it.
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
        // activePhaseId captured now so execute() can verify a transition
        // actually happened — confirmed live: fitness-roadmap.service.ts's
        // advanceRoadmap silently no-ops (200 OK, nothing changed) when the
        // current phase still has an ACTIVE cycle, with no field in its
        // response distinguishing that from a real transition.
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
  // Training-cycle management via chat, for the currently ACTIVE cycle.
  // EVALUATE (a separate, pre-existing intent) already handles read-only
  // "how is my cycle going" status/progress questions — these two only
  // fire on an explicit close/cancel verb (see fitness-agent-intent.ts).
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
   * "Gửi plan hiện tại cho PT xem" — PREVIEW ONLY. Resolves which program (id + monotonic version) and which PT (an ACTIVE contract,
   * verified with user-service) would receive it, and creates a PENDING confirmation action. Nothing is sent until the user confirms;
   * a PT is never chosen on the user's behalf when there are several; the PT's decision is theirs (this agent cannot approve, and
   * cannot create or change a contract). Fails closed when the contract list cannot be read.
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

    // Re-asking for the same plan/PT while a card is still pending reuses it (no pile of identical confirmations).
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
  // Today's scheduled workout session — start/skip/cancel via chat.
  // Deliberately scoped to session-level ops only (see the shared
  // AgentActionKindSchema comment): per-exercise/per-set completion during
  // an active session needs real-time state, not a one-shot chat confirm.
  // One shared propose method since START/SKIP/CANCEL only differ in verb
  // and which tool call executes on confirm.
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
