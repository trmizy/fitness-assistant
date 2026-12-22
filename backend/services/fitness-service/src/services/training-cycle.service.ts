// Service của TrainingCycle: một khối thực thi/đánh giá (có DRAFT/ACTIVE/COMPLETED/ANALYZED). Program gắn với cycle qua WorkoutSchedule,
// không qua TrainingCycle.planId (field này không bao giờ được ghi). Quyết định thích ứng do CycleAssessment giữ (KEEP/PROGRESS/ADJUST/DELOAD/REBUILD).
import { prisma } from "../repositories/prisma";
import type { Prisma } from "../generated/prisma";
import { redisClient } from "../repositories/redis";
import { logger } from "@gym-coach/shared";
import {
  fetchInBodySeries,
  fetchInBodyById,
  fetchLatestInBodyOnOrBefore,
  fetchUserProfile,
  type InBodyEntrySnapshot,
} from "../clients/user.client";
import { analyzeCycleSafe, assessCycleSafe } from "../clients/ai.client";
import { pushCycleAssessmentNotification } from "../clients/notification.client";
import {
  computeAdherence,
  computeWorkoutMetrics,
  computeNewPRs,
} from "./training-cycle-metrics.service";
import { evaluateAlerts, type CycleAlert } from "./training-cycle-alerts.service";
import type { ProgressSignals } from "./training-cycle-classification.service";
import { cycleThresholds } from "../config/cycle-thresholds.config";
import { computeCycleMetrics, type CycleMetricsResult } from "./cycle-metrics.engine";
import { cycleFeedbackAggregator, type CycleFeedbackSummaryResult } from "./cycle-feedback-aggregator";
import { evaluateCycle as runDecisionEngine, type CycleDecision, type ActionScope } from "./cycle-decision.engine";
import { assertScheduleDateEditable, APP_SCHEDULE_TIME_ZONE, cycleStartScheduleDate, scheduledDateLabel, todayAsScheduleDate } from "../utils/schedule-lock.util";
import { classifyDayState } from "../utils/activity-heatmap.util";
import { aggregateCycleAdherence, type CycleAdherenceDayInput } from "../utils/cycle-adherence.util";
import {
  computePlannedVsActual,
  aggregateCyclePlannedVsActual,
  type PlannedExerciseOccurrence,
  type ActualCompletedSet,
} from "../utils/planned-vs-actual.util";
import { buildCycleBaselineMetrics, buildCycleTargetMetrics } from "./cycle-baseline-snapshot.util";
import { computeWeightTrend } from "./weight-trend.util";
import {
  evaluateNutritionAdaptive,
  redistributeMacros,
  DIET_BREAK_REASON_CODES,
  DIET_BREAK_REASON_CODE_PT_INITIATED,
  type NutritionDecisionResult,
} from "./nutrition-decision.engine";
import { checkNutritionGoalMacroConsistency, assertCalorieFloor } from "./nutrition-goal-macro-validator";
import { nutritionRepository } from "../repositories/nutrition.repository";
import { computeInitialNutritionPrescription } from "./nutrition-bootstrap.engine";
import { systemClock, type Clock } from "../utils/clock";
import { resolveCycleGoal } from "./effective-goal.service";
import type { CreateTrainingCycleInput, UpdateTrainingCycleInput, SessionFeedbackInput } from "../models/training-cycle.models";

const PROGRESS_CACHE_TTL_SECONDS = 120;

function progressCacheKey(cycleId: string): string {
  return `cycle-progress:${cycleId}`;
}

/** Xóa cache tiến độ trên Redis theo kiểu best-effort — Redis hỏng thì không làm lỗi caller. */
export async function invalidateCycleProgressCache(cycleId: string): Promise<void> {
  try {
    await redisClient.del(progressCacheKey(cycleId));
  } catch (err) {
    logger.warn({ err: (err as Error).message, cycleId }, "[training-cycle] cache invalidation failed");
  }
}

const ACTION_SCOPE_TO_ALLOWED_CHANGES: Record<ActionScope, string[]> = {
  none: [],
  minor_adjustment: ["VOLUME", "LOAD", "REPS", "EXERCISE", "FREQUENCY"],
  deload: ["DELOAD", "VOLUME", "LOAD"],
  full_rebuild: ["VOLUME", "LOAD", "REPS", "EXERCISE", "FREQUENCY", "DELOAD"],
};

/** Cắt về 00:00 UTC của cùng ngày — khớp cách WorkoutSchedule.date được lưu
 * (chỉ ngày, không có giờ). Trước đây dùng nguyên instant new Date() /
 * new Date(startDate) (có giờ/phút) làm ngày bắt đầu cycle nên loại mất các
 * buổi đã log TRONG CHÍNH NGÀY ĐÓ khỏi truy vấn adherence (date >= startDate),
 * vì dòng lịch lưu 00:00:00 nằm trước thời điểm bắt đầu giữa ngày. */
function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** Hình dạng lỗi Prisma khi vi phạm unique (P2002), không phụ thuộc cứng
 * vào class lỗi export từ @prisma/client. */
function isUniqueConstraintError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "P2002";
}

// Tuần thứ mấy của cycle (bắt đầu từ 1): 7 ngày = 1 tuần, tối thiểu là 1.
function weekOfCycle(startDate: Date, asOf: Date): number {
  const days = Math.floor((asOf.getTime() - startDate.getTime()) / 86_400_000);
  return Math.max(1, Math.floor(days / 7) + 1);
}

/**
 * Roadmap P3.4 "Training consistency and adherence" — dựng đầu vào theo từng
 * ngày mà aggregateCycleAdherence (cycle-adherence.util.ts) cần, trên TOÀN BỘ
 * cửa sổ kế hoạch của cycle (từ cycle.startDate đến cycle.endDate — cố ý
 * không cắt ở "hôm nay" như windowEnd của getCycleReport cho dinh dưỡng, vì
 * buổi "planned" (sắp tới) về bản chất còn nằm trong tương lai).
 * Dùng lại classifyDayState (P3.2, activity-heatmap.util.ts) NGUYÊN VẸN cho
 * từng ngày lịch — cùng logic nguồn/đích của buổi dời lịch mà Activity
 * Heatmap đã chứng minh đúng, áp cho khoảng ngày của một cycle.
 */
function buildCycleAdherenceDays(
  schedules: Array<{ date: Date; status: string; originalPlannedDate: Date | null }>,
  cycleStartDate: Date,
  cycleEndDate: Date,
  now: Date,
): CycleAdherenceDayInput[] {
  const todayLabel = scheduledDateLabel(todayAsScheduleDate(now));
  const statusByDateLabel = new Map(schedules.map((s) => [scheduledDateLabel(s.date), s.status]));
  const movedAwayDateLabels = new Set(
    schedules.filter((s) => s.originalPlannedDate).map((s) => scheduledDateLabel(s.originalPlannedDate!)),
  );

  const days: CycleAdherenceDayInput[] = [];
  const cursor = startOfUtcDay(cycleStartDate);
  const end = startOfUtcDay(cycleEndDate);
  while (cursor <= end) {
    const dateLabel = scheduledDateLabel(cursor);
    const state = classifyDayState({
      dateLabel,
      todayLabel,
      scheduleStatusAtDate: statusByDateLabel.get(dateLabel) ?? null,
      hasOriginalPlanMovedAway: movedAwayDateLabels.has(dateLabel),
    });
    days.push({ state, hasRealSchedule: statusByDateLabel.has(dateLabel) });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

/**
 * Roadmap P3.5 "Planned vs actual training volume" — dựng hai mảng đầu vào
 * phẳng cho computePlannedVsActual (planned-vs-actual.util.ts) từ dòng DB
 * thật. Chỉ lấy dòng lịch (a) có dữ liệu log thật (COMPLETED hoặc
 * PARTIALLY_COMPLETED — §25: "completed sessions") và (b) thật sự liên kết
 * về ngày kế hoạch (programDayId) và buổi tập đã log (workoutId) — buổi tự
 * log ngoài kế hoạch không có gì để so và bị loại đúng (khớp quy tắc "chỉ
 * bài tập thuộc kế hoạch" của computePlannedVsActual).
 * "Actual" cố ý chỉ gồm các set của CHÍNH những buổi này (không lấy các buổi
 * khác của người dùng cho cùng bài tập) để phép so sánh cùng điều kiện.
 */
async function buildPlannedVsActualInputs(
  schedules: Array<{ status: string; programDayId: string | null; workoutId: string | null }>,
): Promise<{ plannedOccurrences: PlannedExerciseOccurrence[]; actualSets: ActualCompletedSet[] }> {
  const qualifying = schedules.filter(
    (s) => (s.status === "COMPLETED" || s.status === "PARTIALLY_COMPLETED") && s.programDayId && s.workoutId,
  ) as Array<{ status: string; programDayId: string; workoutId: string }>;

  if (qualifying.length === 0) return { plannedOccurrences: [], actualSets: [] };

  const programDayIds = [...new Set(qualifying.map((s) => s.programDayId))];
  const workoutIds = [...new Set(qualifying.map((s) => s.workoutId))];

  const [planExercises, actualSetRows] = await Promise.all([
    prisma.workoutProgramExercise.findMany({
      where: { programDayId: { in: programDayIds } },
      select: {
        programDayId: true,
        exerciseId: true,
        sets: true,
        reps: true,
        weight: true,
        duration: true,
        exercise: { select: { exerciseName: true, loggingMode: true } },
      },
    }),
    prisma.workoutSet.findMany({
      where: { completed: true, workoutExercise: { workoutId: { in: workoutIds } } },
      select: {
        weight: true,
        reps: true,
        durationSeconds: true,
        distanceMeters: true,
        workoutExercise: { select: { exerciseId: true } },
      },
    }),
  ]);

  const planExercisesByDayId = new Map<string, typeof planExercises>();
  for (const pe of planExercises) {
    const list = planExercisesByDayId.get(pe.programDayId) ?? [];
    list.push(pe);
    planExercisesByDayId.set(pe.programDayId, list);
  }

  // Mỗi (dòng lịch x bài tập kế hoạch) là một lần xuất hiện — một ngày
  // program dùng lại cho N buổi thật trong cycle thì tính N lần, không phải 1.
  const plannedOccurrences: PlannedExerciseOccurrence[] = [];
  for (const s of qualifying) {
    const dayExercises = planExercisesByDayId.get(s.programDayId) ?? [];
    for (const pe of dayExercises) {
      plannedOccurrences.push({
        exerciseId: pe.exerciseId,
        exerciseName: pe.exercise.exerciseName,
        loggingMode: pe.exercise.loggingMode,
        sets: pe.sets,
        reps: pe.reps,
        weight: pe.weight,
        duration: pe.duration,
      });
    }
  }

  const actualSets: ActualCompletedSet[] = actualSetRows.map((s) => ({
    exerciseId: s.workoutExercise.exerciseId,
    weight: s.weight,
    reps: s.reps,
    durationSeconds: s.durationSeconds,
    distanceMeters: s.distanceMeters,
  }));

  return { plannedOccurrences, actualSets };
}

// Tóm tắt "rolling" của cycle tính tại thời điểm asOf: adherence, volume theo tuần, xu hướng e1RM/RPE,
// PR mới, chuỗi InBody trong cửa sổ và các cảnh báo. Là số liệu đo thực tế, không phải dự báo.
async function buildRollingSummary(
  userId: string,
  planId: string | null,
  startDate: Date,
  asOf: Date,
  goal: string | null,
  cycleId?: string,
) {
  const [adherence, workoutMetrics, inBodySeries] = await Promise.all([
    computeAdherence(userId, planId, startDate, asOf, cycleId),
    computeWorkoutMetrics(userId, startDate, asOf, planId),
    fetchInBodySeries(userId, startDate, asOf),
  ]);

  const newPRs = await computeNewPRs(userId, workoutMetrics.sets, startDate);

  const alerts: CycleAlert[] = evaluateAlerts({
    goal,
    inBodySeries,
    adherence,
    rpeTrend: workoutMetrics.rpeTrend,
    weekOfCycle: weekOfCycle(startDate, asOf),
  });

  return {
    adherence,
    volumeByWeek: workoutMetrics.volumeByWeek,
    volumeChangePct: workoutMetrics.volumeChangePct,
    e1rmTrend: workoutMetrics.e1rmTrend,
    rpeTrend: workoutMetrics.rpeTrend,
    newPRs,
    inBodySeries,
    alerts,
    computedAt: new Date().toISOString(),
  };
}

// Hình dạng dòng trả về của các truy vấn raw SQL bên dưới — phản chiếu
// type Prisma của CycleAssessment cộng thêm các cột Phase 2 (workflow dinh
// dưỡng của PT) mà Prisma Client đã generate trên máy này chưa biết tới (cố
// ý dùng raw SQL — xem nutrition.repository.ts, cùng một cách xử lý đã có sẵn
// trong codebase cho tình huống cột đi trước bước generate).
export type CycleAssessmentNutritionRow = {
  id: string;
  cycleId: string;
  nutritionDecision: string | null;
  nutritionConfidence: string | null;
  nutritionProposedChanges: unknown;
  nutritionReasonCodes: unknown;
  nutritionAiHeadline: string | null;
  nutritionAiExplanation: string | null;
  nutritionUserDecision: string;
  nutritionReviewedAt: Date | null;
  nutritionReviewedByUserId: string | null;
  nutritionReviewedByRole: string | null;
  nutritionPtNote: string | null;
  appliedNutritionGoalId: string | null;
};

// Lấy assessment mà đề xuất dinh dưỡng sẽ được review: theo assessmentId nếu có, không thì bản mới nhất của cycle (raw SQL).
export async function findAssessmentForNutritionReview(
  cycleId: string,
  assessmentId?: string,
): Promise<CycleAssessmentNutritionRow | null> {
  const rows = assessmentId
    ? await prisma.$queryRaw<CycleAssessmentNutritionRow[]>`
        SELECT
          id, cycle_id AS "cycleId", nutrition_decision AS "nutritionDecision",
          nutrition_confidence AS "nutritionConfidence",
          nutrition_proposed_changes AS "nutritionProposedChanges",
          nutrition_reason_codes AS "nutritionReasonCodes",
          nutrition_ai_headline AS "nutritionAiHeadline",
          nutrition_ai_explanation AS "nutritionAiExplanation",
          nutrition_user_decision AS "nutritionUserDecision",
          nutrition_reviewed_at AS "nutritionReviewedAt",
          nutrition_reviewed_by_user_id AS "nutritionReviewedByUserId",
          nutrition_reviewed_by_role AS "nutritionReviewedByRole",
          nutrition_pt_note AS "nutritionPtNote",
          applied_nutrition_goal_id AS "appliedNutritionGoalId"
        FROM cycle_assessments WHERE id = ${assessmentId} AND cycle_id = ${cycleId}
      `
    : await prisma.$queryRaw<CycleAssessmentNutritionRow[]>`
        SELECT
          id, cycle_id AS "cycleId", nutrition_decision AS "nutritionDecision",
          nutrition_confidence AS "nutritionConfidence",
          nutrition_proposed_changes AS "nutritionProposedChanges",
          nutrition_reason_codes AS "nutritionReasonCodes",
          nutrition_ai_headline AS "nutritionAiHeadline",
          nutrition_ai_explanation AS "nutritionAiExplanation",
          nutrition_user_decision AS "nutritionUserDecision",
          nutrition_reviewed_at AS "nutritionReviewedAt",
          nutrition_reviewed_by_user_id AS "nutritionReviewedByUserId",
          nutrition_reviewed_by_role AS "nutritionReviewedByRole",
          nutrition_pt_note AS "nutritionPtNote",
          applied_nutrition_goal_id AS "appliedNutritionGoalId"
        FROM cycle_assessments WHERE cycle_id = ${cycleId} AND status = 'COMPLETED'
        ORDER BY assessment_version DESC LIMIT 1
      `;
  return rows[0] ?? null;
}

/**
 * Mô hình diet break (2026-09-07) — xem doc của dietBreakThresholdWeeks trong
 * cycle-thresholds.config.ts để biết nghiên cứu làm cơ sở. Lùi qua các cycle
 * trước liên tiếp có mục tiêu WEIGHT_LOSS (theo cycleIndex) để tìm điểm bắt
 * đầu của chuỗi thâm hụt calo liên tục hiện tại, rồi kiểm tra trong khoảng đó
 * có đề xuất diet break nào đã được chấp nhận không — nếu có thì ngày bắt
 * đầu của đợt nghỉ mới là mốc đúng (gần hơn), không phải ngày bắt đầu đợt
 * cắt ban đầu. Trả null với cycle không phải WEIGHT_LOSS (evaluateNutritionAdaptive
 * vốn không bao giờ đề xuất diet break ngoài WEIGHT_LOSS, nhưng làm vậy tránh
 * hẳn việc duyệt DB cho trường hợp phổ biến).
 */
export async function computeWeeksSinceDeficitPhaseStarted(
  userId: string,
  currentCycle: { cycleIndex: number; startDate: Date; goal: string | null },
): Promise<number | null> {
  if (currentCycle.goal !== "WEIGHT_LOSS") return null;

  let earliestStart = currentCycle.startDate;
  let cycleIndex = currentCycle.cycleIndex;
  while (cycleIndex > 1) {
    const prior = await prisma.trainingCycle.findFirst({
      where: { userId, cycleIndex: cycleIndex - 1 },
      select: { goal: true, startDate: true },
    });
    if (!prior || prior.goal !== "WEIGHT_LOSS") break;
    earliestStart = prior.startDate;
    cycleIndex -= 1;
  }

  // NutritionGoal của một diet break được tạo qua đường ACCEPTED bình thường
  // (xem applyNutritionReviewDecision) và luôn có sourceAssessmentId — tìm bản
  // gần nhất (nếu có) mà assessment của nó thật sự đề xuất diet break, chứ
  // không phải bất kỳ goal nào đã được chấp nhận.
  const candidateGoals = await prisma.nutritionGoal.findMany({
    where: { userId, validFrom: { gte: earliestStart }, sourceAssessmentId: { not: null } },
    select: { validFrom: true, sourceAssessmentId: true },
    orderBy: { validFrom: "desc" },
  });
  let referenceDate = earliestStart;
  for (const g of candidateGoals) {
    const assessment = await prisma.cycleAssessment.findUnique({
      where: { id: g.sourceAssessmentId! },
      select: { nutritionReasonCodes: true },
    });
    const codes = Array.isArray(assessment?.nutritionReasonCodes)
      ? (assessment!.nutritionReasonCodes as unknown as string[])
      : [];
    if (DIET_BREAK_REASON_CODES.some((c) => codes.includes(c))) {
      referenceDate = g.validFrom;
      break; // candidateGoals is validFrom desc, so the first match is the most recent break
    }
  }

  const days = Math.floor((Date.now() - referenceDate.getTime()) / 86_400_000);
  return days / 7;
}

/**
 * Lõi dùng chung cho cả việc client tự accept/reject
 * (trainingCycleService.acceptNutritionRecommendation/reject...) lẫn
 * Approve/Modify/Reject của PT (trainingCycleService.ptReviewNutritionRecommendation)
 * — caller tự chịu trách nhiệm phân quyền (client: sở hữu cycle; PT: quan hệ
 * PT-client đang active + cycle thuộc id CỦA CLIENT). Hàm này chỉ biết "ai
 * đang nhận review này với vai trò gì", không tự suy ra quyền.
 *
 * Claim có điều kiện nguyên tử (spec §28/§29/Phase 2 §XII — áp dụng idempotent,
 * không áp đôi khi chạy đồng thời, và hành động của PT không bị accept cũ của
 * client đè lên âm thầm hoặc ngược lại): mệnh đề WHERE kiểm tra lại
 * nutrition_user_decision='PENDING' ngay ở tầng DB, nên hai lần review đồng
 * thời trên CÙNG assessment — từ client, từ PT, hoặc cả hai — không thể cùng
 * "thắng"; bên commit trước đưa dòng ra khỏi PENDING, bên sau UPDATE 0 dòng.
 */
async function applyNutritionReviewDecision(
  cycleId: string,
  clientUserId: string,
  decision: "ACCEPTED" | "REJECTED" | "MODIFIED_BY_PT",
  actor: {
    actingUserId: string;
    actingRole: "CLIENT" | "PT";
    assessmentId?: string;
    modifiedGoal?: { calories: number; protein: number; carbs: number; fat: number };
    ptNote?: string;
  },
) {
  const assessment = await findAssessmentForNutritionReview(cycleId, actor.assessmentId);
  if (!assessment) throw { status: 404, message: "Assessment not found" };
  if (!assessment.nutritionDecision) {
    throw { status: 404, message: "No nutrition recommendation on this assessment" };
  }

  // Safety-floor audit (2026-09-07) — kiểm tra số do PT tự nhập TRƯỚC khi claim
  // nguyên tử bên dưới, không bao giờ sau: dòng này chỉ claim (rời PENDING)
  // được một lần, nên nếu kiểm tra lỗi sau khi claim thì assessment sẽ vĩnh
  // viễn không review được nữa — PT gõ nhầm là làm client không thể xử lý
  // đề xuất này nữa. Xem doc của assertCalorieFloor về ba chỗ không nhất quán
  // của sàn an toàn mà check này (và check tương tự trong nhánh
  // MODIFIED_BY_PT bên dưới) đã đóng lại.
  if (decision === "MODIFIED_BY_PT") {
    const macroCheck = checkNutritionGoalMacroConsistency(
      actor.modifiedGoal!.calories,
      actor.modifiedGoal!.protein,
      actor.modifiedGoal!.carbs,
      actor.modifiedGoal!.fat,
    );
    if (!macroCheck.consistent) {
      throw {
        status: 400,
        message: `Mục tiêu không nhất quán: ${actor.modifiedGoal!.protein}g protein + ${actor.modifiedGoal!.carbs}g carb + ${actor.modifiedGoal!.fat}g fat = ${macroCheck.computedCalories} kcal, không khớp với ${actor.modifiedGoal!.calories} kcal đã nhập (chênh ${Math.abs(macroCheck.discrepancyKcal)} kcal). Vui lòng điều chỉnh cho khớp trước khi lưu.`,
        code: "NUTRITION_GOAL_MACRO_MISMATCH",
        computedCalories: macroCheck.computedCalories,
      };
    }
    assertCalorieFloor(actor.modifiedGoal!.calories, "PT");
  }

  const claim = await prisma.$executeRaw`
    UPDATE cycle_assessments
    SET nutrition_user_decision = ${decision},
        nutrition_reviewed_at = NOW(),
        nutrition_reviewed_by_user_id = ${actor.actingUserId},
        nutrition_reviewed_by_role = ${actor.actingRole},
        nutrition_pt_note = ${actor.ptNote ?? null}
    WHERE id = ${assessment.id} AND nutrition_user_decision = 'PENDING'
  `;
  if (claim === 0) {
    throw { status: 409, message: "This nutrition recommendation has already been reviewed" };
  }

  let appliedNutritionGoalId: string | null = null;
  if (decision === "ACCEPTED" && assessment.nutritionProposedChanges) {
    const proposed = assessment.nutritionProposedChanges as Partial<{
      calories: number;
      protein: number;
      carbs: number;
      fat: number;
    }>;
    const current = await nutritionRepository.findGoalByUserId(clientUserId);
    const merged = {
      calories: proposed.calories ?? current?.calories ?? 2000,
      protein: proposed.protein ?? current?.protein ?? 150,
      carbs: proposed.carbs ?? current?.carbs ?? 200,
      fat: proposed.fat ?? current?.fat ?? 65,
      waterMl: current?.waterMl ?? null,
    };
    const reasonCodes = Array.isArray(assessment.nutritionReasonCodes)
      ? (assessment.nutritionReasonCodes as unknown as string[])
      : [];
    const newGoal = await nutritionRepository.upsertGoal(clientUserId, merged, {
      reason: reasonCodes.length > 0 ? reasonCodes.join("; ") : undefined,
      triggeredBy: actor.actingRole === "PT" ? "PT" : "AI_ADAPTIVE",
      trainingCycleId: cycleId,
      createdByUserId: actor.actingRole === "PT" ? actor.actingUserId : null,
      sourceAssessmentId: assessment.id,
    });
    appliedNutritionGoalId = newGoal.id;
  } else if (decision === "MODIFIED_BY_PT") {
    // Số của chính PT — không bao giờ lấy assessment.nutritionProposedChanges
    // (spec: PT có thể kê thứ AI không hề đề xuất). Đã kiểm tra (nhất quán
    // macro + sàn an toàn) ở trên, TRƯỚC claim nguyên tử — xem comment ở đó để
    // biết vì sao thứ tự quan trọng.
    const current = await nutritionRepository.findGoalByUserId(clientUserId);
    const newGoal = await nutritionRepository.upsertGoal(
      clientUserId,
      {
        calories: actor.modifiedGoal!.calories,
        protein: actor.modifiedGoal!.protein,
        carbs: actor.modifiedGoal!.carbs,
        fat: actor.modifiedGoal!.fat,
        waterMl: current?.waterMl ?? null,
      },
      {
        reason: actor.ptNote || "PT đã điều chỉnh mục tiêu dinh dưỡng dựa trên đề xuất của AI.",
        triggeredBy: "PT",
        trainingCycleId: cycleId,
        createdByUserId: actor.actingUserId,
        sourceAssessmentId: assessment.id,
      },
    );
    appliedNutritionGoalId = newGoal.id;
  }

  if (appliedNutritionGoalId) {
    await prisma.$executeRaw`
      UPDATE cycle_assessments SET applied_nutrition_goal_id = ${appliedNutritionGoalId} WHERE id = ${assessment.id}
    `;
  }

  try {
    await prisma.recommendationAudit.updateMany({
      where: { assessmentId: assessment.id, engineVersion: "nutrition-adaptive-v1", userAction: null },
      data: {
        userAction: decision === "REJECTED" ? "rejected" : "accepted",
        userActionAt: new Date(),
      },
    });
  } catch (err) {
    logger.warn({ err: (err as Error).message, cycleId }, "[training-cycle] nutrition recommendation audit update failed");
  }

  const updated = await findAssessmentForNutritionReview(cycleId, assessment.id);
  return { ...updated, appliedNutritionGoalId: appliedNutritionGoalId ?? updated?.appliedNutritionGoalId ?? null };
}

type CycleLinkDb = Pick<Prisma.TransactionClient, "fitnessRoadmap" | "trainingCycle">;

/**
 * Cycle ACTIVE phải thuộc phase active của roadmap khi người dùng có roadmap — workout.service
 * (resolveScheduleTrainingCycleId) từ chối xếp lịch vào cycle không thuộc phase đó (409 "does not belong to the active roadmap
 * phase"). Các đường của roadmap (activatePhase, advanceRoadmap) và đường xếp lịch đã gắn phase;
 * còn POST /training-cycles chung, kích hoạt DRAFT và nutrition bootstrap thì không, để lại một cycle ACTIVE không có phase
 * trên AWS DEV (2026-11-19, tạo ngay sau khi cycle trước chuyển ANALYZED) và chặn mọi lần lưu plan AI bằng lỗi 500. Hàm này gắn
 * phase giống cách workout.service làm. Không làm gì nếu cycle không ACTIVE, đã có phase, hoặc người dùng không có phase roadmap active.
 */
export async function linkCycleToActiveRoadmapPhase<T extends { id: string; status: string; roadmapPhaseId?: string | null; configuration?: unknown }>(
  db: CycleLinkDb,
  userId: string,
  cycle: T,
): Promise<T> {
  if (cycle.status !== "ACTIVE" || cycle.roadmapPhaseId) return cycle;
  const roadmap = await db.fitnessRoadmap.findFirst({
    where: { userId, status: "ACTIVE", archivedAt: null },
    include: { phases: { where: { status: "ACTIVE" }, orderBy: { phaseIndex: "asc" }, take: 1 } },
  });
  const phase = roadmap?.phases?.[0];
  if (!phase) return cycle;
  // Chỉ tính cycle đã có số thứ tự: Postgres xếp NULL trước khi sắp DESC, nên dòng chưa đánh số sẽ làm bộ đếm quay lại 1.
  const latest = await db.trainingCycle.findFirst({
    where: { roadmapPhaseId: phase.id, sequenceInPhase: { not: null } },
    orderBy: { sequenceInPhase: "desc" },
    select: { sequenceInPhase: true },
  });
  const linked = await db.trainingCycle.update({
    where: { id: cycle.id },
    data: {
      roadmapPhaseId: phase.id,
      sequenceInPhase: (latest?.sequenceInPhase ?? 0) + 1,
      ...(cycle.configuration == null ? { configuration: { roadmapPhaseType: phase.phaseType, roadmapPhaseId: phase.id } as any } : {}),
    },
  });
  return linked as unknown as T;
}

export const trainingCycleService = {
  /**
     * startCycle + linkCycleToActiveRoadmapPhase trong một transaction. Dùng ở mọi điểm vào KHÔNG tự biết roadmap
     * (POST /training-cycles chung, nutrition bootstrap) để người dùng đang theo roadmap không bao giờ có cycle ACTIVE nằm ngoài phase active.
     */
  async startCycleInActivePhase(
    userId: string,
    planId: string | null,
    startDate?: string,
    durationDays = 30,
    extra?: Pick<CreateTrainingCycleInput, "name" | "status" | "targetMetrics" | "configuration">,
  ) {
    return prisma.$transaction(async (tx) => {
      const created = await trainingCycleService.startCycle(userId, planId, startDate, durationDays, extra, systemClock, tx);
      return linkCycleToActiveRoadmapPhase(tx, userId, created);
    });
  },

  /** Tương thích ngược: gọi chỉ với (userId, planId, startDate,
     * durationDays) thì chạy ĐÚNG như trước (tạo và kích hoạt ngay). Truyền
     * extra.status: "DRAFT" là mới — tạo mà chưa kích hoạt, cho luồng
     * POST /:id/start mới. */
  async startCycle(
    userId: string,
    planId: string | null,
    startDate?: string,
    durationDays = 30,
    extra?: Pick<CreateTrainingCycleInput, "name" | "status" | "targetMetrics" | "configuration">,
    clock: Clock = systemClock,
    db: typeof prisma | Prisma.TransactionClient = prisma,
  ) {
    const requestedStatus = extra?.status ?? "ACTIVE";

    if (requestedStatus === "ACTIVE") {
      const existing = await db.trainingCycle.findFirst({
        where: { userId, status: "ACTIVE", archivedAt: null },
      });
      if (existing) {
        throw { status: 409, message: "An active training cycle already exists" };
      }
    }

    // Lưu ngày (date-only), không phải instant — xem doc của startOfUtcDay. Dùng
    // instant thô trước đây làm các buổi của chính ngày bắt đầu bị loại khỏi
    // mọi truy vấn adherence/metrics sau đó. Không có startDate tường minh thì
    // nhãn là hôm nay theo múi giờ của app, không phải ngày UTC của server.
    const start = cycleStartScheduleDate(startDate, clock.now());
    if (!start) {
      throw { status: 400, message: "startDate must be a valid date" };
    }
    const end = new Date(start);
    end.setDate(end.getDate() + durationDays);

    const [profile, startInBody, lastCycle] = await Promise.all([
      fetchUserProfile(userId),
      fetchLatestInBodyOnOrBefore(userId, start),
      db.trainingCycle.findFirst({
        where: { userId },
        orderBy: { cycleIndex: "desc" },
        select: { cycleIndex: true },
      }),
    ]);

    // Chỉ chụp snapshot baseline/target đúng lúc cycle thật sự kích hoạt — cycle
    // DRAFT chưa bắt đầu (khớp quy tắc startInbodyId: null cho DRAFT ngay
    // phía trên) và sẽ được chụp sau, trong startDraftCycle, lúc kích hoạt thật.
    const baselineMetrics =
      requestedStatus === "ACTIVE"
        ? buildCycleBaselineMetrics(startInBody, profile?.currentWeight)
        : null;
    // extra.targetMetrics (do caller/PT cung cấp) luôn thắng khi có;
    // không thì chụp snapshot từ mục tiêu hiện tại của profile.
    const targetMetrics =
      extra?.targetMetrics ??
      (requestedStatus === "ACTIVE" ? buildCycleTargetMetrics(profile?.targetWeight) : null);

    try {
      return await db.trainingCycle.create({
        data: {
          userId,
          planId,
          cycleIndex: (lastCycle?.cycleIndex ?? 0) + 1,
          startDate: start,
          endDate: end,
          durationDays,
          goal: profile?.goal ?? null,
          status: requestedStatus,
          startInbodyId: requestedStatus === "ACTIVE" ? (startInBody?.id ?? null) : null,
          name: extra?.name,
          baselineMetrics: baselineMetrics as any,
          targetMetrics: targetMetrics as any,
          configuration: extra?.configuration as any,
          timezoneAtStart: APP_SCHEDULE_TIME_ZONE,
        },
      });
    } catch (err) {
      // Lần findFirst ở trên chỉ là đường nhanh / để báo lỗi dễ hiểu; nó KHÔNG
      // đóng được cửa sổ race (hai request đồng thời đều có thể qua trước khi
      // bên nào commit). Bảo đảm thật là unique index một phần của DB trên
      // (user_id) WHERE status='ACTIVE' AND archived_at IS NULL (xem migration
      // add_training_cycle_active_unique_constraint): insert của bên thua dính
      // P2002 ở đây và được đổi thành cùng một 409 gọn thay vì 500 thô, nên
      // hai request "start cycle" đồng thời luôn kết thúc với đúng một cycle ACTIVE.
      if (requestedStatus === "ACTIVE" && isUniqueConstraintError(err)) {
        throw { status: 409, message: "An active training cycle already exists" };
      }
      throw err;
    }
  },

  /** Chuyển DRAFT -> ACTIVE — đặt startDate/endDate/startInbodyId ngay lúc
     * kích hoạt (không phải lúc tạo), vì cycle DRAFT có thể nằm chưa bắt đầu
     * một thời gian. */
  async startDraftCycle(cycleId: string, userId: string, clock: Clock = systemClock) {
    const cycle = await prisma.trainingCycle.findFirst({ where: { id: cycleId, userId } });
    if (!cycle) throw { status: 404, message: "Training cycle not found" };
    if (cycle.status !== "DRAFT") {
      throw { status: 409, message: "Only a DRAFT cycle can be started" };
    }
    const existingActive = await prisma.trainingCycle.findFirst({
      where: { userId, status: "ACTIVE", archivedAt: null },
    });
    if (existingActive) {
      throw { status: 409, message: "An active training cycle already exists" };
    }

    const start = todayAsScheduleDate(clock.now());
    const end = new Date(start);
    end.setDate(end.getDate() + cycle.durationDays);
    const [startInBody, profile] = await Promise.all([
      fetchLatestInBodyOnOrBefore(userId, start),
      fetchUserProfile(userId),
    ]);
    const baselineMetrics = buildCycleBaselineMetrics(startInBody, profile?.currentWeight);
    // Cycle DRAFT có thể đã mang targetMetrics do caller cung cấp từ lúc tạo
    // (xem startCycle) — chỉ chụp từ mục tiêu của profile ở đây nếu chưa có.
    const targetMetrics = cycle.targetMetrics ?? buildCycleTargetMetrics(profile?.targetWeight);

    try {
      return await prisma.$transaction(async (tx) => {
        const activated = await tx.trainingCycle.update({
          where: { id: cycleId },
          data: {
            status: "ACTIVE",
            startDate: start,
            endDate: end,
            startInbodyId: startInBody?.id ?? null,
            baselineMetrics: baselineMetrics as any,
            targetMetrics: targetMetrics as any,
            timezoneAtStart: APP_SCHEDULE_TIME_ZONE,
          },
        });
        // DRAFT được kích hoạt khi roadmap đang chạy thì vào phase active của nó (xem linkCycleToActiveRoadmapPhase)
        return linkCycleToActiveRoadmapPhase(tx, userId, activated);
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw { status: 409, message: "An active training cycle already exists" };
      }
      throw err;
    }
  },

  async updateCycle(cycleId: string, userId: string, updates: UpdateTrainingCycleInput) {
    const cycle = await prisma.trainingCycle.findFirst({ where: { id: cycleId, userId } });
    if (!cycle) throw { status: 404, message: "Training cycle not found" };
    if (!["DRAFT", "ACTIVE"].includes(cycle.status)) {
      throw { status: 409, message: "Cannot update a cycle that has already been closed" };
    }
    return prisma.trainingCycle.update({
      where: { id: cycleId },
      data: {
        ...(updates.name !== undefined ? { name: updates.name } : {}),
        ...(updates.targetMetrics !== undefined ? { targetMetrics: updates.targetMetrics as any } : {}),
        ...(updates.configuration !== undefined ? { configuration: updates.configuration as any } : {}),
      },
    });
  },

  /**
     * Người dùng chủ động bỏ cycle — khác với kết quả INSUFFICIENT_DATA của
     * completeCycle. "Kết thúc chu kỳ" (completeCycle) vẫn là người dùng yêu cầu
     * một lần đánh giá, và bị chặn theo độ đủ dữ liệu; cancelCycle dành cho người
     * muốn bỏ hẳn cycle, KHÔNG đánh giá gì, dù có bao nhiêu dữ liệu (vd bắt đầu
     * nhầm, đổi kế hoạch, đổi ý). Không tính progressSignals, không gọi AI.
     * Cycle DRAFT cũng hủy được (bỏ trước khi kích hoạt).
     */
  async cancelCycle(cycleId: string, userId: string, clock: Clock = systemClock) {
    const cycle = await prisma.trainingCycle.findFirst({ where: { id: cycleId, userId } });
    if (!cycle) throw { status: 404, message: "Training cycle not found" };
    if (!["ACTIVE", "DRAFT"].includes(cycle.status)) {
      throw { status: 409, message: "Only an ACTIVE or DRAFT cycle can be cancelled" };
    }
    const now = clock.now();
    const updated = await prisma.trainingCycle.update({
      where: { id: cycleId },
      data: {
        status: "CANCELLED",
        endDate: now,
        actualEndDate: now,
      },
    });
    await invalidateCycleProgressCache(cycleId);
    return updated;
  },

  /**
     * Xóa mềm cycle (đặt archivedAt, không xóa dòng thật — giữ nguyên lịch sử
     * CycleAssessment/CycleSessionFeedback/CycleInBodyLink để audit, cùng lý do
     * với archivePlan/archiveNutritionPlan của ai-service). Đã archive thì bị
     * loại khỏi listCycles/getActiveCycle (và khỏi check chống trùng ACTIVE trong
     * startCycle/startDraftCycle) nhưng vẫn lấy trực tiếp được qua getCycle/:id —
     * giống tiền lệ của plan. Idempotent: archive cycle đã archive thì trả
     * archivedAt hiện có thay vì báo lỗi.
     */
  async deleteCycle(cycleId: string, userId: string) {
    const cycle = await prisma.trainingCycle.findFirst({ where: { id: cycleId, userId } });
    if (!cycle) throw { status: 404, message: "Training cycle not found" };
    if (cycle.archivedAt) return cycle;

    const archived = await prisma.trainingCycle.update({
      where: { id: cycleId },
      data: { archivedAt: new Date() },
    });
    await invalidateCycleProgressCache(cycleId);
    return archived;
  },

  /** Số liệu rolling của cycle ACTIVE, tính mới (không dùng bản tóm tắt cuối đã cache). */
  async getActiveCycle(userId: string, clock: Clock = systemClock) {
    const cycle = await prisma.trainingCycle.findFirst({
      where: { userId, status: "ACTIVE", archivedAt: null },
      orderBy: { startDate: "desc" },
    });
    if (!cycle) throw { status: 404, message: "No active training cycle" };

    const summary = await buildRollingSummary(
      userId,
      cycle.planId,
      cycle.startDate,
      clock.now(),
      await resolveCycleGoal(cycle),
      cycle.id,
    );

    return { cycle, summary };
  },

  /**
     * Đóng cycle: tính tóm tắt rolling cuối + progressSignals tất định, đặt
     * COMPLETED. Sau đó kích hoạt phân tích AI KHÔNG chặn response (có thể mất vài
     * chục giây) — dòng chuyển sang ANALYZED khi xong, hoặc giữ COMPLETED với
     * quyết định aiFallback nếu lời gọi lỗi. Caller nên poll
     * GET /training-cycles/:id để thấy bước chuyển sang ANALYZED.
     */
  async completeCycle(cycleId: string, userId: string, endInbodyId?: string, clock: Clock = systemClock) {
    const cycle = await prisma.trainingCycle.findFirst({
      where: { id: cycleId, userId },
    });
    if (!cycle) throw { status: 404, message: "Training cycle not found" };
    if (cycle.status !== "ACTIVE") {
      throw { status: 409, message: "Training cycle is already completed" };
    }

    const now = clock.now();
    let endInBody = endInbodyId ? await fetchInBodyById(userId, endInbodyId) : null;
    let lowConfidence = false;
    if (!endInBody) {
      endInBody = await fetchLatestInBodyOnOrBefore(userId, now);
      lowConfidence = true; // completed without a fresh, explicitly-chosen end measurement
    }

    const rolling = await buildRollingSummary(userId, cycle.planId, cycle.startDate, now, await resolveCycleGoal(cycle), cycle.id);

    // Cổng đủ dữ liệu — khớp các cổng CYCLE_TOO_SHORT / TOO_FEW_COMPLETED_SESSIONS
    // của luồng /evaluate mới (cycle-decision.engine.ts), áp thêm ở đây vì đường
    // cũ này trước đó KHÔNG có kiểm tra dữ liệu tối thiểu nào và sẽ tự tin phân
    // loại PROGRESSING/PLATEAU/DECLINING (và kích hoạt phân tích AI + đề xuất
    // thật) kể cả cycle đóng trong ngày với 0 buổi hoàn thành. Vẫn cho đóng sớm
    // (cycle vẫn sang trạng thái đóng) — chỉ chặn việc phân loại tiến độ tự
    // tin và lời gọi AI.
    const t = cycleThresholds.assessment;
    const daysElapsed = Math.floor((now.getTime() - cycle.startDate.getTime()) / 86_400_000);
    const insufficientReasons: string[] = [];
    if (daysElapsed < t.minimumCycleDays) insufficientReasons.push("CYCLE_TOO_SHORT");
    if (rolling.adherence.total === 0) insufficientReasons.push("NO_SCHEDULED_SESSIONS");
    else if (rolling.adherence.completed < t.minimumCompletedSessions) insufficientReasons.push("TOO_FEW_COMPLETED_SESSIONS");

    if (insufficientReasons.length > 0) {
      const finalSummary = { ...rolling, progressSignals: null, closedAt: now.toISOString() };
      return prisma.trainingCycle.update({
        where: { id: cycleId },
        data: {
          status: "ANALYZED",
          endDate: now,
          endInbodyId: endInBody?.id ?? null,
          lowConfidence,
          decision: "INSUFFICIENT_DATA",
          summary: finalSummary as any,
          aiAnalysis: { insufficientData: true, reasonCodes: insufficientReasons } as any,
        },
      });
    }

    // Đường hợp nhất (Phase 7): đóng cycle giờ chạy CÙNG Adaptive Decision
    // Engine với POST /:id/evaluate (computeCycleMetrics -> runDecisionEngine ->
    // giải thích assessCycleSafe -> CycleAssessment có version), thay cho pipeline
    // 3 trạng thái classifyProgress()+analyzeCycleSafe() độc lập cũ. Nhờ đó
    // "đóng cycle" và "đánh giá cycle" hội tụ về một engine tất định và một dấu
    // vết audit (RecommendationAudit), nên route/UI dựng trên endpoint nào cũng
    // thấy quyết định nhất quán. classifyProgress/runAnalysis/analyzeCycleSafe cũ
    // được giữ (không xóa) vì không nơi nào khác trong file gọi completeCycle
    // theo cách thứ hai, nhưng không còn gọi tới được từ luồng production nào —
    // xem ghi chú deprecated ở runAnalysis bên dưới.
    const updated = await prisma.trainingCycle.update({
      where: { id: cycleId },
      data: {
        status: "COMPLETED",
        endDate: now,
        endInbodyId: endInBody?.id ?? null,
        lowConfidence,
      },
    });

    const assessment = await this.runVersionedAssessment(updated, userId, clock);

    return prisma.trainingCycle.update({
      where: { id: cycleId },
      data: {
        status: "ANALYZED",
        decision: assessment.decision,
        summary: { ...rolling, closedAt: now.toISOString(), unifiedAssessmentId: assessment.id } as any,
      },
    });
  },

  /**
     * @deprecated Đã được runVersionedAssessment (Adaptive Decision Engine)
     * thay thế; completeCycle() giờ gọi thẳng hàm đó. Giữ nguyên, không route nào
     * dùng, chỉ phòng khi payload phân tích/test cũ còn tham chiếu dạng này —
     * đừng nối lại vào completeCycle().
     * Gọi ai-service rồi lưu quyết định.
     */
  async runAnalysis(
    cycleId: string,
    userId: string,
    cycle: { cycleIndex: number; goal: string | null; startDate: Date; endDate: Date; durationDays: number; lowConfidence: boolean; planId: string | null },
    startInBody: Awaited<ReturnType<typeof fetchInBodyById>>,
    endInBody: Awaited<ReturnType<typeof fetchInBodyById>>,
    progressSignals: ProgressSignals,
    experienceLevel: "BEGINNER" | "INTERMEDIATE" | "ADVANCED" | "UNKNOWN" = "UNKNOWN",
  ) {
    const priorCycles = await prisma.trainingCycle.findMany({
      where: { userId, status: { in: ["COMPLETED", "ANALYZED"] }, id: { not: cycleId } },
      orderBy: { cycleIndex: "desc" },
      take: 3,
      select: { cycleIndex: true, decision: true, summary: true },
    });

    const payload = {
      userId,
      cycle: {
        cycleIndex: cycle.cycleIndex,
        goal: await resolveCycleGoal(cycle),
        startDate: cycle.startDate,
        endDate: cycle.endDate,
        durationDays: cycle.durationDays,
        lowConfidence: cycle.lowConfidence,
        experienceLevel,
      },
      progressSignals,
      inbody: { series: null, start: startInBody, end: endInBody },
      currentPlan: { planId: cycle.planId },
      priorCycles: priorCycles.map((c) => ({
        cycleIndex: c.cycleIndex,
        decision: c.decision,
        cycleReview: (c.summary as any)?.progressSignals ?? null,
      })),
    };

    const result = await analyzeCycleSafe(userId, payload);

    if (!result) {
      // ai-service không tới được/lỗi — dùng ánh xạ dự phòng tất định, không có LLM
      const fallbackDecision =
        progressSignals.overallTrend === "PROGRESSING"
          ? "KEEP"
          : progressSignals.overallTrend === "PLATEAU"
            ? "ADJUST"
            : "NEW_PLAN";
      await prisma.trainingCycle.update({
        where: { id: cycleId },
        data: {
          status: "ANALYZED",
          decision: fallbackDecision,
          aiAnalysis: { aiFallback: true, reason: "analyze-cycle call failed" },
        },
      });
      return;
    }

    await prisma.trainingCycle.update({
      where: { id: cycleId },
      data: {
        status: "ANALYZED",
        decision: result.decision,
        aiAnalysis: result as any,
      },
    });
  },

  async listCycles(userId: string, limit = 20) {
    return prisma.trainingCycle.findMany({
      where: { userId, archivedAt: null },
      orderBy: { startDate: "desc" },
      take: limit,
    });
  },

  async getCycle(cycleId: string, userId: string) {
    const cycle = await prisma.trainingCycle.findFirst({
      where: { id: cycleId, userId },
    });
    if (!cycle) throw { status: 404, message: "Training cycle not found" };
    return cycle;
  },

  /** Phase 3 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — tổng hợp
     * feedback buổi tập tất định cho một cycle. Tính mới ở mỗi lần gọi (rẻ, là
     * hàm thuần của dữ liệu hiện tại) và lưu thành snapshot mới nhất. */
  async getSessionFeedbackSummary(cycleId: string, userId: string) {
    await this.getCycle(cycleId, userId); // ownership check, 404s if not found/not owned
    return cycleFeedbackAggregator.computeAndPersist(cycleId);
  },

  /** Người dùng duyệt một quyết định — ghi plan cho cycle N+1 (việc mở cycle đó là một lời gọi riêng). */
  async approveDecision(cycleId: string, userId: string, nextPlanId: string) {
    const cycle = await prisma.trainingCycle.findFirst({ where: { id: cycleId, userId } });
    if (!cycle) throw { status: 404, message: "Training cycle not found" };
    if (cycle.status !== "ANALYZED") {
      throw { status: 409, message: "Cycle must be analyzed before a decision can be approved" };
    }
    return prisma.trainingCycle.update({
      where: { id: cycleId },
      data: { nextPlanId },
    });
  },

  // ── Phần bổ sung của Adaptive Training Cycle Evaluation ──────────────────

  /** Liên kết một bản ghi InBody với cycle khi người dùng xác nhận nó nên
     * tính vào xu hướng của cycle (spec: "inbody.created -> link với cycle active
     * nếu user xác nhận -> invalidate progress cache"). Idempotent — liên kết
     * cùng một bản ghi hai lần là no-op, không phải lỗi, nếu không
     * @@unique([cycleId, inbodyEntryId]) sẽ gây 500. */
  async linkInBodyEntry(cycleId: string, userId: string, inbodyEntryId: string) {
    const cycle = await prisma.trainingCycle.findFirst({ where: { id: cycleId, userId } });
    if (!cycle) throw { status: 404, message: "Training cycle not found" };
    if (!["DRAFT", "ACTIVE"].includes(cycle.status)) {
      throw { status: 409, message: "Cannot link new measurements to a closed cycle" };
    }
    const entry = await fetchInBodyById(userId, inbodyEntryId);
    if (!entry) throw { status: 404, message: "InBody entry not found" };

    const link = await prisma.cycleInBodyLink.upsert({
      where: { cycleId_inbodyEntryId: { cycleId, inbodyEntryId } },
      create: { cycleId, inbodyEntryId },
      update: {},
    });
    await invalidateCycleProgressCache(cycleId);
    return link;
  },

  /**
     * Ghi nhanh readiness/RPE/đau sau buổi tập, upsert theo từng
     * WorkoutSchedule (1:1, @@unique trên workoutScheduleId) — cấp dữ liệu cho cờ
     * an toàn về đau của Decision Engine và phần training-load/monotony của báo
     * cáo (Foster, 1998). Quyền sở hữu được kiểm qua chính WorkoutSchedule
     * (userId), không chỉ qua cycle, vì lịch mới là thứ người dùng thật sự đã
     * hoàn thành.
     */
  async submitSessionFeedback(
    cycleId: string,
    userId: string,
    workoutScheduleId: string,
    input: SessionFeedbackInput,
  ) {
    const schedule = await prisma.workoutSchedule.findFirst({
      where: { id: workoutScheduleId, userId, trainingCycleId: cycleId },
    });
    if (!schedule) throw { status: 404, message: "Workout session not found for this cycle" };
    assertScheduleDateEditable(schedule.date);

    const feedback = await prisma.cycleSessionFeedback.upsert({
      where: { workoutScheduleId },
      create: { cycleId, workoutScheduleId, ...input },
      update: { ...input },
    });
    await invalidateCycleProgressCache(cycleId);
    return feedback;
  },

  /** Mọi bản ghi InBody liên quan tới xu hướng thành phần cơ thể của cycle:
     * các dòng CycleInBodyLink tường minh cộng snapshot đầu/cuối của chính cycle
     * (đã loại trùng) — để phân tích chất lượng/xu hướng chạy được cả khi người
     * dùng chưa từng dùng tính năng "liên kết bản ghi với cycle". */
  async collectCycleInBodyEntries(
    cycleId: string,
    userId: string,
    cycle: { startInbodyId: string | null; endInbodyId: string | null },
  ): Promise<InBodyEntrySnapshot[]> {
    const links = await prisma.cycleInBodyLink.findMany({
      where: { cycleId },
      select: { inbodyEntryId: true },
    });
    const ids = new Set<string>(links.map((l) => l.inbodyEntryId));
    if (cycle.startInbodyId) ids.add(cycle.startInbodyId);
    if (cycle.endInbodyId) ids.add(cycle.endInbodyId);

    const entries = await Promise.all([...ids].map((id) => fetchInBodyById(userId, id)));
    return entries.filter((e): e is InBodyEntrySnapshot => e != null);
  },

  /** Phase 2 — chạy Adaptive Nutrition Decision Engine cho một lần đánh giá
     * cycle, dùng lại CHÍNH CycleMetricsResult đã tính cho quyết định tập luyện
     * (không lấy metrics lần hai). Cố ý tự lấy cửa sổ InBody gần đây riêng qua
     * fetchInBodySeries (không dùng kết quả hẹp hơn của collectCycleInBodyEntries,
     * chỉ gồm các bản ghi đã liên kết tường minh với cycle) —
     * weight-trend.util.ts cần cửa sổ gần đây thật sự bất kể người dùng đã tự
     * liên kết bản ghi nào. Trả null (không bao giờ throw) khi tra cứu lỗi — vấn
     * đề của đánh giá dinh dưỡng không được làm hỏng assessment tập luyện đi cùng. */
  async evaluateNutritionForCycle(params: {
    userId: string;
    goal: "WEIGHT_LOSS" | "MUSCLE_GAIN" | "MAINTENANCE" | "ATHLETIC_PERFORMANCE" | "RECOMPOSITION" | null;
    metrics: CycleMetricsResult;
    cycleDurationDays: number;
    now: Date;
    /** Mô hình diet break (2026-09-07) — cả hai đều tùy chọn và an toàn với
         * null, nên mọi caller HIỆN CÓ (lúc thêm chưa có caller nào khác, nhưng
         * khớp cách đặt các tham số tín hiệu tùy chọn khác của file) vẫn chạy mà
         * không có tín hiệu diet break, nghĩa là evaluateNutritionAdaptive không
         * bao giờ đề xuất nó. */
    cycle?: { cycleIndex: number; startDate: Date };
    profile?: {
      currentWeight?: number | null;
      heightCm?: number | null;
      age?: number | null;
      gender?: "MALE" | "FEMALE" | "OTHER" | null;
      activityLevel?:
        | "SEDENTARY"
        | "LIGHTLY_ACTIVE"
        | "MODERATELY_ACTIVE"
        | "VERY_ACTIVE"
        | "EXTREMELY_ACTIVE"
        | null;
    } | null;
  }): Promise<NutritionDecisionResult | null> {
    try {
      const trendWindowStart = new Date(
        params.now.getTime() - cycleThresholds.weightTrend.trendWindowDays * 86_400_000,
      );
      const [recentInBody, activeGoalRow] = await Promise.all([
        fetchInBodySeries(params.userId, trendWindowStart, params.now),
        nutritionRepository.findGoalByUserId(params.userId),
      ]);
      const weightTrend = computeWeightTrend(
        recentInBody.map((e) => ({ date: e.date, weight: e.weight })),
        params.now,
        cycleThresholds.weightTrend,
      );
      const activeNutritionGoal = activeGoalRow
        ? {
            calories: activeGoalRow.calories,
            protein: activeGoalRow.protein,
            carbs: activeGoalRow.carbs,
            fat: activeGoalRow.fat,
          }
        : null;

      const weeksSinceDeficitPhaseStarted = params.cycle
        ? await computeWeeksSinceDeficitPhaseStarted(params.userId, {
            cycleIndex: params.cycle.cycleIndex,
            startDate: params.cycle.startDate,
            goal: params.goal,
          })
        : null;
      // Dùng lại đúng công thức BMR/TDEE mà đơn kê khởi tạo ban đầu đã dùng (xem
      // nutrition-bootstrap.engine.ts) — ước lượng calo duy trì mới, không cũ/
      // cache, và chỉ tính khi đủ dữ liệu profile để làm an toàn (thiếu bất kỳ
      // field nào ở đây thì đơn giản là không đề xuất diet break, cùng quy tắc
      // "không đoán" mà bước kiểm tra field thiếu của bootstrap engine đã áp dụng).
      const p = params.profile;
      const estimatedMaintenanceCalories =
        p && p.currentWeight != null && p.heightCm != null && p.age != null && p.gender != null && p.activityLevel != null
          ? computeInitialNutritionPrescription({
              weightKg: p.currentWeight,
              heightCm: p.heightCm,
              age: p.age,
              gender: p.gender,
              goal: "MAINTENANCE",
              activityLevel: p.activityLevel,
              experienceLevel: null,
              useMaintenanceOnly: true,
            }).maintenanceCalories
          : null;

      // targetWeightKg hiện chưa được evaluateNutritionAdaptive đọc thật sự (các
      // quy tắc theo mục tiêu dựa vào tốc độ xu hướng, không tính trực tiếp
      // khoảng cách tới mục tiêu) — giữ trong type đầu vào cho lớp giải thích /
      // dùng sau, lấy từ profile mà caller đã fetch thay vì tra cứu thêm lần hai.
      return evaluateNutritionAdaptive({
        weeksSinceDeficitPhaseStarted,
        estimatedMaintenanceCalories,
        goal: params.goal,
        targetWeightKg: null,
        weightTrend,
        metrics: params.metrics,
        activeNutritionGoal,
        cycleDurationDaysSoFar: params.cycleDurationDays,
      });
    } catch (err) {
      logger.warn({ err: (err as Error).message, userId: params.userId }, "[training-cycle] nutrition evaluation failed");
      return null;
    }
  },

  /** Quyết định assessment COMPLETED mới nhất của từng cycle trước gần đây của
     * người dùng (mới nhất trước) — cấp cho quy tắc REBUILD "hai cycle liên tiếp
     * bị bỏ lỡ" của Decision Engine. Cycle chưa từng có assessment kiểu mới bị bỏ
     * qua (không backfill từ cột decision 3 trạng thái cũ — âm tính giả ở đây là
     * hướng an toàn, chỉ làm REBUILD chậm kích hoạt tới khi có lịch sử thật). */
  async getPriorCycleDecisions(userId: string, excludeCycleId: string): Promise<CycleDecision[]> {
    const priorCycles = await prisma.trainingCycle.findMany({
      where: { userId, id: { not: excludeCycleId } },
      orderBy: { cycleIndex: "desc" },
      take: 2,
      select: { id: true },
    });
    const decisions: CycleDecision[] = [];
    for (const c of priorCycles) {
      const latest = await prisma.cycleAssessment.findFirst({
        where: { cycleId: c.id, status: "COMPLETED" },
        orderBy: { assessmentVersion: "desc" },
        select: { decision: true },
      });
      if (latest?.decision) decisions.push(latest.decision as CycleDecision);
    }
    return decisions;
  },

  /** Tiến độ rolling được cache cho một cycle cụ thể (theo id, không chỉ cycle
     * active) bằng engine metrics Phase-1 giàu hơn. Cache Redis với TTL ngắn,
     * bị xóa khi có buổi tập hoàn thành mới / liên kết InBody mới. */
  async getCycleProgress(cycleId: string, userId: string, clock: Clock = systemClock) {
    const cycle = await this.getCycle(cycleId, userId);

    const cacheKey = progressCacheKey(cycleId);
    try {
      const cached = await redisClient.get(cacheKey);
      if (cached) return JSON.parse(cached);
    } catch (err) {
      logger.warn({ err: (err as Error).message, cycleId }, "[training-cycle] progress cache read failed");
    }

    const priorityExercises = ((cycle.configuration as any)?.priorityExercises ?? []) as string[];
    const inBodyEntries = await this.collectCycleInBodyEntries(cycleId, userId, cycle);
    const metrics = await computeCycleMetrics({
      cycleId,
      userId,
      planId: cycle.planId,
      goal: await resolveCycleGoal(cycle),
      startDate: cycle.startDate,
      asOf: clock.now(),
      inBodyEntries,
      priorityExercises,
    });

    const result = { cycle, metrics, computedAt: new Date().toISOString() };
    try {
      await redisClient.setEx(cacheKey, PROGRESS_CACHE_TTL_SECONDS, JSON.stringify(result));
    } catch (err) {
      logger.warn({ err: (err as Error).message, cycleId }, "[training-cycle] progress cache write failed");
    }
    return result;
  },

  /**
     * Báo cáo đầy đủ "đã xảy ra gì trong cycle này" — các buổi tập đã hoàn thành/
     * bỏ lỡ (kèm feedback readiness/RPE/đau từng buổi) và mức tuân thủ dinh dưỡng
     * (protein/calo/carb/fat thực tế log qua NutritionMealCompletion so với
     * NutritionGoal của người dùng), cộng tóm tắt thành phần cơ thể/tiến độ đã
     * tính sẵn. Toàn bộ là dữ liệu cùng service (không gọi cross-service như
     * InBody), nên đọc đồng bộ, không cache — dùng để mở theo yêu cầu từ lịch sử
     * cycle, không poll.
     */
  async getCycleReport(cycleId: string, userId: string) {
    const cycle = await this.getCycle(cycleId, userId);
    const windowStart = cycle.startDate;
    const windowEnd = ["COMPLETED", "ANALYZED"].includes(cycle.status) ? cycle.endDate : new Date();
    const now = new Date();

    const [schedules, feedbackRows, mealCompletions, nutritionGoal] = await Promise.all([
      prisma.workoutSchedule.findMany({ where: { trainingCycleId: cycleId }, orderBy: { date: "asc" } }),
      prisma.cycleSessionFeedback.findMany({ where: { cycleId } }),
      prisma.nutritionMealCompletion.findMany({
        where: { userId, logDate: { gte: windowStart, lte: windowEnd } },
        orderBy: { logDate: "asc" },
      }),
      prisma.nutritionGoal.findFirst({ where: { userId, status: "ACTIVE" } }),
    ]);

    const feedbackByScheduleId = new Map(feedbackRows.map((f) => [f.workoutScheduleId, f]));
    const completedSessions = schedules.filter((s) => s.status === "COMPLETED");
    // Mọi trạng thái khác COMPLETED (SKIPPED, CANCELLED, PARTIALLY_COMPLETED,
    // NOT_STARTED/IN_PROGRESS bị bỏ dở) của buổi đã qua ngày đều tính là bỏ lỡ —
    // cố ý không phân biệt *vì sao* không hoàn thành, vì Decision Engine chỉ
    // cần biết "người dùng có làm buổi đã lên kế hoạch hay không".
    const missedSessions = schedules.filter((s) => s.status !== "COMPLETED" && s.date < now);
    const upcomingSessions = schedules.filter((s) => s.status !== "COMPLETED" && s.date >= now);

    const sessionDetails = completedSessions.map((s) => {
      const feedback = feedbackByScheduleId.get(s.id);
      return {
        date: s.date,
        completedExercises: s.completedExercises,
        totalExercises: s.totalExercises,
        readinessScore: feedback?.readinessScore ?? null,
        sessionRpe: feedback?.sessionRpe ?? null,
        painScore: feedback?.painScore ?? null,
        notes: feedback?.notes ?? null,
      };
    });
    const highPainSessions = sessionDetails.filter((s) => (s.painScore ?? 0) >= 5);

    const byDay = new Map<string, { protein: number; calories: number; carbs: number; fat: number; loggedMeals: number }>();
    let skippedMeals = 0;
    let partialMeals = 0;
    let completedMeals = 0;
    for (const m of mealCompletions) {
      const key = m.logDate.toISOString().slice(0, 10);
      if (m.status === "SKIPPED") skippedMeals += 1;
      else if (m.status === "PARTIAL") partialMeals += 1;
      else if (m.status === "COMPLETED") completedMeals += 1;
      if (m.status === "COMPLETED" || m.status === "PARTIAL") {
        const day = byDay.get(key) ?? { protein: 0, calories: 0, carbs: 0, fat: 0, loggedMeals: 0 };
        day.protein += m.consumedProtein ?? 0;
        day.calories += m.consumedCalories ?? 0;
        day.carbs += m.consumedCarbs ?? 0;
        day.fat += m.consumedFat ?? 0;
        day.loggedMeals += 1;
        byDay.set(key, day);
      }
    }
    const loggedDays = [...byDay.values()];
    const avg = (key: "protein" | "calories" | "carbs" | "fat"): number | null =>
      loggedDays.length > 0 ? loggedDays.reduce((sum, d) => sum + d[key], 0) / loggedDays.length : null;

    const avgProtein = avg("protein");
    const avgCalories = avg("calories");
    const avgCarbs = avg("carbs");
    const avgFat = avg("fat");
    const proteinAdherencePct =
      avgProtein != null && nutritionGoal?.protein ? Math.round((avgProtein / nutritionGoal.protein) * 100) : null;
    const caloriesAdherencePct =
      avgCalories != null && nutritionGoal?.calories ? Math.round((avgCalories / nutritionGoal.calories) * 100) : null;

    // Protein theo kg thể trọng, khoảng dựa trên bằng chứng (không chỉ NutritionGoal
    // người dùng tự đặt): các meta-analysis trên người tập kháng lực hội tụ về
    // ~1.6-2.2 g/kg/ngày cho phì đại cơ, lợi ích giảm dần khi vượt mức đó
    // (Morton et al. 2018, tổng quan dose-response Nutrition Reviews 2021). Dùng
    // cân nặng InBody gần nhất trong chính cycle (đã có sẵn trong
    // cycle.summary.inBodySeries), không gọi cross-service trực tiếp — cùng lý
    // do với phần còn lại của báo cáo.
    const PROTEIN_EVIDENCE_RANGE_G_PER_KG = { min: 1.6, max: 2.2 };
    const inBodySeriesForWeight = ((cycle.summary as any)?.inBodySeries ?? []) as Array<{ date: string; weight: number }>;
    const latestKnownWeight =
      inBodySeriesForWeight.length > 0 ? inBodySeriesForWeight[inBodySeriesForWeight.length - 1].weight : null;
    const proteinPerKg =
      avgProtein != null && latestKnownWeight ? Math.round((avgProtein / latestKnownWeight) * 100) / 100 : null;

    // Training load của buổi (sRPE x thời lượng) và monotony/strain của Foster —
    // độ biến thiên tải tập giữa các ngày trong mỗi khối 7 ngày. Monotony >= 2.0
    // là ngưỡng được trích dẫn rộng rãi gắn với nguy cơ quá tải/ốm/chấn thương
    // tăng (Foster, 1998; được các tài liệu theo dõi tải tập sau này xác nhận).
    // Chỉ tính cho buổi có CẢ sessionRpe đã log lẫn thời lượng đã ghi — không
    // bịa dữ liệu cho buổi thiếu một trong hai.
    const reportWindowDays = Math.max(1, Math.ceil((windowEnd.getTime() - windowStart.getTime()) / 86_400_000));
    const dailyLoad = new Array(reportWindowDays).fill(0) as number[];
    for (const s of completedSessions) {
      const feedback = feedbackByScheduleId.get(s.id);
      if (feedback?.sessionRpe != null && s.durationSeconds != null) {
        const dayIndex = Math.floor((s.date.getTime() - windowStart.getTime()) / 86_400_000);
        if (dayIndex >= 0 && dayIndex < reportWindowDays) {
          dailyLoad[dayIndex] += feedback.sessionRpe * (s.durationSeconds / 60);
        }
      }
    }
    const hasTrainingLoadData = dailyLoad.some((v) => v > 0);
    const weeklyTrainingLoad: Array<{ week: number; totalLoad: number; monotony: number | null; strain: number | null }> = [];
    for (let i = 0, week = 1; i < dailyLoad.length; i += 7, week += 1) {
      const block = dailyLoad.slice(i, i + 7);
      const total = block.reduce((a, b) => a + b, 0);
      const mean = total / block.length;
      const variance = block.reduce((sum, v) => sum + (v - mean) ** 2, 0) / block.length;
      const sd = Math.sqrt(variance);
      const monotony = sd > 0 ? Math.round((mean / sd) * 100) / 100 : null;
      const strain = monotony != null ? Math.round(total * monotony) : null;
      weeklyTrainingLoad.push({ week, totalLoad: Math.round(total), monotony, strain });
    }
    const highMonotonyWeeks = weeklyTrainingLoad.filter((w) => w.monotony != null && w.monotony >= 2.0).length;

    // Tăng vọt volume theo tuần, dùng lại volumeByWeek đã tính (không tính lại) —
    // các bước nhảy lớn đột ngột là mối lo mà hướng dẫn theo dõi training load
    // cảnh báo qua tỉ lệ khối lượng cấp:mạn; ở đây giữ dạng chênh lệch tuần-qua-tuần
    // đơn giản mang tính thông tin, không phải khẳng định lâm sàng.
    const volumeByWeek = ((cycle.summary as any)?.volumeByWeek ?? []) as Array<{ week: number; totalVolumeKg: number }>;
    const volumeWeekOverWeekPct = volumeByWeek.map((w, i) => {
      if (i === 0) return { week: w.week, changePct: null as number | null };
      const prev = volumeByWeek[i - 1].totalVolumeKg;
      if (!prev) return { week: w.week, changePct: null as number | null };
      return { week: w.week, changePct: Math.round(((w.totalVolumeKg - prev) / prev) * 100) };
    });
    const rapidVolumeIncrease = volumeWeekOverWeekPct.some((w) => w.changePct != null && w.changePct > 50);

    const totalDueSessions = completedSessions.length + missedSessions.length;

    // Roadmap P3.4 "Training consistency and adherence" — phân tích
    // planned/completed/rescheduled/missed phong phú hơn, dựng từ đúng các dòng
    // schedules đã fetch ở trên (không thêm truy vấn). Các field
    // completed/missed/upcoming/completionRate ở trên GIỮ NGUYÊN (caller hiện
    // có vẫn chạy) — đây chỉ là phần bổ sung.
    const adherenceDays = buildCycleAdherenceDays(schedules, cycle.startDate, cycle.endDate, now);
    const adherenceBreakdown = aggregateCycleAdherence(adherenceDays);
    const rescheduledSessions = schedules
      .filter((s) => s.originalPlannedDate)
      .map((s) => ({ from: s.originalPlannedDate as Date, to: s.date, status: s.status }));

    // Roadmap P3.5 "Planned vs actual training volume" — theo từng chế độ tập
    // (cảnh báo rõ của §25 chống "volume = kg × reps" chung cho mọi loại), dựng
    // từ program/kế hoạch cycle hiện tại và các buổi đã hoàn thành.
    const { plannedOccurrences, actualSets } = await buildPlannedVsActualInputs(schedules);
    const plannedVsActualByExercise = computePlannedVsActual(plannedOccurrences, actualSets);
    const plannedVsActualTotals = aggregateCyclePlannedVsActual(plannedVsActualByExercise);

    const flags: string[] = [];
    if (proteinAdherencePct != null && proteinAdherencePct < 85) flags.push("PROTEIN_BELOW_TARGET");
    if (proteinPerKg != null && proteinPerKg < PROTEIN_EVIDENCE_RANGE_G_PER_KG.min) flags.push("PROTEIN_BELOW_EVIDENCE_RANGE");
    if (skippedMeals > 0 && skippedMeals >= completedMeals) flags.push("FREQUENT_SKIPPED_MEALS");
    if (totalDueSessions > 0 && missedSessions.length > completedSessions.length) flags.push("FREQUENT_MISSED_SESSIONS");
    if (highPainSessions.length > 0) flags.push("PAIN_REPORTED");
    if (hasTrainingLoadData && highMonotonyWeeks > 0) flags.push("HIGH_TRAINING_MONOTONY");
    if (rapidVolumeIncrease) flags.push("RAPID_VOLUME_INCREASE");

    return {
      cycle,
      window: { startDate: windowStart, endDate: windowEnd },
      workouts: {
        totalScheduled: schedules.length,
        completed: completedSessions.length,
        missed: missedSessions.length,
        upcoming: upcomingSessions.length,
        completionRate: totalDueSessions > 0 ? Math.round((completedSessions.length / totalDueSessions) * 100) : 0,
        missedSessions: missedSessions.map((s) => ({ date: s.date })),
        sessionDetails,
        highPainSessions,
        // Roadmap P3.4 — phân tích "planned / completed / rescheduled / missed" của
        // §24, trên TOÀN BỘ cửa sổ cycle (gồm cả buổi planned tương lai, khác các
        // field ở trên). adherencePct có thể khác completionRate ở trên một cách
        // hợp lệ: completionRate = completed/(completed+missed) và KHÔNG thấy
        // reschedule (buổi dời lịch rồi hoàn thành chỉ đơn giản tính là
        // completed, buổi dời lịch mà vẫn pending biến mất khỏi cả tử lẫn mẫu);
        // adherencePct = completed/(completed+partial+missed+rescheduled) — mọi
        // buổi đã đến lượt, kể cả buổi bị dời.
        breakdown: adherenceBreakdown,
        rescheduledSessions,
      },
      trainingLoad: {
        hasData: hasTrainingLoadData,
        weeklyLoad: weeklyTrainingLoad,
        monotonyThreshold: 2.0,
      },
      nutrition: {
        daysLogged: loggedDays.length,
        totalDaysInWindow: reportWindowDays,
        avgProtein,
        targetProtein: nutritionGoal?.protein ?? null,
        proteinAdherencePct,
        proteinPerKgBodyWeight: proteinPerKg,
        proteinEvidenceRangeGPerKg: PROTEIN_EVIDENCE_RANGE_G_PER_KG,
        avgCalories,
        targetCalories: nutritionGoal?.calories ?? null,
        caloriesAdherencePct,
        avgCarbs,
        targetCarbs: nutritionGoal?.carbs ?? null,
        avgFat,
        targetFat: nutritionGoal?.fat ?? null,
        completedMeals,
        partialMeals,
        skippedMeals,
      },
      // Roadmap P3.5 "Planned vs actual training volume" — giới hạn ở các bài tập
      // thật sự thuộc kế hoạch (§25: "Use current program/cycle plan and completed
      // sessions"); tách theo chế độ cho từng bài (không bao giờ gộp thành một con
      // số "volume" cho mọi chế độ — xem doc của planned-vs-actual.util.ts).
      plannedVsActual: {
        byExercise: plannedVsActualByExercise,
        totals: plannedVsActualTotals,
      },
      bodyComposition: (cycle.summary as any)?.inBodySeries ?? [],
      volumeWeekOverWeekPct,
      progressSignals: (cycle.summary as any)?.progressSignals ?? null,
      alerts: (cycle.summary as any)?.alerts ?? [],
      newPRs: (cycle.summary as any)?.newPRs ?? [],
      flags,
    };
  },

  /**
     * Luồng đánh giá mới, giàu hơn: metrics tất định (Phase 1) -> Decision
     * Engine (Phase 2) -> LLM chỉ giải thích (Phase 3, ai-service /ai/assess-cycle)
     * -> lưu thành CycleAssessment có version. Chạy ĐỒNG BỘ (khác /complete cũ
     * chạy nền và không chờ) vì đây là hành động có chủ đích, theo yêu cầu của
     * người dùng và mong có kết quả mới, không phải tác dụng phụ tự động của việc
     * đóng cycle.
     *
     * Idempotent theo (cycleId, assessmentVersion): nếu đã có một lần đánh giá
     * PENDING cho cycle thì trả về ngay thay vì chạy lần tính toán đồng thời thứ
     * hai. Ràng buộc DB @@unique([cycleId, assessmentVersion]) là lớp chốt cuối
     * cho cửa sổ race còn lại.
     */
  async evaluateCycle(cycleId: string, userId: string) {
    const cycle = await prisma.trainingCycle.findFirst({ where: { id: cycleId, userId } });
    if (!cycle) throw { status: 404, message: "Training cycle not found" };
    if (cycle.status === "DRAFT") {
      throw { status: 409, message: "Cannot evaluate a draft cycle before it is started" };
    }
    return this.runVersionedAssessment(cycle, userId);
  },

  /**
     * Bộ chạy Adaptive Decision Engine dùng chung (hợp nhất Phase 7) — MỘT nơi duy
     * nhất gọi computeCycleMetrics -> runDecisionEngine -> assessCycleSafe -> lưu
     * CycleAssessment có version + dòng audit. Được gọi từ cả evaluateCycle()
     * (POST /:id/evaluate, trên cycle ACTIVE hoặc đã đóng) và completeCycle()
     * (POST /:id/complete, ngay sau khi đóng cycle) nên "đóng cycle" và "đánh giá
     * cycle" luôn ra cùng loại quyết định, từ cùng engine, cùng dấu vết audit —
     * không có hai bộ phân loại lệch nhau cho cùng một quyết định.
     */
  async runVersionedAssessment(
    cycle: {
      id: string;
      planId: string | null;
      goal: string | null;
      startDate: Date;
      endDate: Date | null;
      cycleIndex: number;
      durationDays: number;
      name: string | null;
      configuration: unknown;
      startInbodyId: string | null;
      endInbodyId: string | null;
    },
    userId: string,
    clock: Clock = systemClock,
  ) {
    const cycleId = cycle.id;
    const pending = await prisma.cycleAssessment.findFirst({
      where: { cycleId, status: "PENDING" },
      orderBy: { assessmentVersion: "desc" },
    });
    if (pending) return pending;

    const lastVersion = await prisma.cycleAssessment.findFirst({
      where: { cycleId },
      orderBy: { assessmentVersion: "desc" },
      select: { assessmentVersion: true },
    });
    const nextVersion = (lastVersion?.assessmentVersion ?? 0) + 1;

    let assessmentRow;
    try {
      assessmentRow = await prisma.cycleAssessment.create({
        data: { cycleId, assessmentVersion: nextVersion, status: "PENDING" },
      });
    } catch (err: any) {
      if (err?.code === "P2002") {
        const concurrent = await prisma.cycleAssessment.findUnique({
          where: { cycleId_assessmentVersion: { cycleId, assessmentVersion: nextVersion } },
        });
        if (concurrent) return concurrent;
      }
      throw err;
    }

    try {
      const completedSessions = await prisma.workoutSchedule.count({
        where: { trainingCycleId: cycleId, status: "COMPLETED" },
      });
      const now = clock.now();
      const cycleDurationDays = Math.max(1, Math.ceil((now.getTime() - cycle.startDate.getTime()) / 86_400_000));
      const priorityExercises = ((cycle.configuration as any)?.priorityExercises ?? []) as string[];
      const inBodyEntries = await this.collectCycleInBodyEntries(cycleId, userId, cycle);

      const metrics = await computeCycleMetrics({
        cycleId,
        userId,
        planId: cycle.planId,
        goal: await resolveCycleGoal(cycle),
        startDate: cycle.startDate,
        asOf: now,
        inBodyEntries,
        priorityExercises,
      });

      const priorCycleDecisions = await this.getPriorCycleDecisions(userId, cycleId);

      // Lấy mới (không snapshot lúc bắt đầu cycle) vì người dùng có thể chỉ đặt giá
      // trị này sau khi cycle đã bắt đầu — luôn là "UNKNOWN" tường minh với Decision
      // Engine/prompt ai-service khi chưa đặt, không bao giờ tự mặc định BEGINNER
      // hay suy ra INTERMEDIATE (xem docs/USER_LEVEL_PERSONALIZATION_PLAN.md §0: gợi
      // ý kỹ thuật nâng cao và quyết định sẵn sàng tăng tiến không được đưa ra khi
      // trình độ chưa được xác minh).
      const profile = await fetchUserProfile(userId);
      const experienceLevel = (profile?.experienceLevel ?? "UNKNOWN") as
        | "BEGINNER"
        | "INTERMEDIATE"
        | "ADVANCED"
        | "UNKNOWN";
      const competesInSport = profile?.competesInSport === true;

      // Phase 5 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — tóm tắt feedback
      // tất định luôn được tính/làm mới ở đây (rẻ, không gọi AI); phần diễn giải
      // AI KHÔNG tự kích hoạt — dùng lại kết quả của lần POST /:id/feedback-analysis
      // tường minh gần nhất (nếu có), để evaluate() không bao giờ phải trả thêm
      // một lượt LLM bất ngờ. Không có phân tích gần đây thì engine chỉ dùng cổng
      // feedback theo quy tắc (vẫn chạy được — xem cycle-decision.engine.ts).
      // Kiểu trả về của computeAndPersist là dòng Prisma kiểu lỏng (cột JSON ra
      // dạng JsonValue); ép lại về kiểu kết quả thuần là an toàn vì mọi field JSON
      // đều được chính aggregator ghi ra từ cùng kiểu đó vài dòng ở trên.
      const cycleFeedbackSummary = (await cycleFeedbackAggregator.computeAndPersist(
        cycleId,
      )) as unknown as CycleFeedbackSummaryResult;
      const latestFeedbackAnalysis = await prisma.cycleFeedbackAnalysisAudit.findFirst({
        where: { cycleId },
        orderBy: { createdAt: "desc" },
      });
      const feedbackSignals = {
        cycleFeedbackSummary,
        aiFeedbackAnalysis: latestFeedbackAnalysis
          ? {
              complaintValidity: latestFeedbackAnalysis.complaintValidity as any,
              recommendedDecisionInfluence: latestFeedbackAnalysis.recommendedDecisionInfluence as any,
              complaintCategories: (latestFeedbackAnalysis.complaintCategories as any) ?? [],
              riskFlags: (latestFeedbackAnalysis.riskFlags as any) ?? [],
            }
          : undefined,
      };

      const engineResult = runDecisionEngine({
        cycleDurationDays,
        completedSessions,
        metrics,
        priorCycleDecisions,
        experienceLevel,
        competesInSport,
        feedbackSignals,
      });

      const allowedChanges = ACTION_SCOPE_TO_ALLOWED_CHANGES[engineResult.recommendedActionScope];

      // Phase 2 — Adaptive Nutrition Decision Engine, đánh giá cùng điểm chạm với
      // quyết định tập luyện ở trên (cùng cửa sổ, cùng lần fetch profile đã có)
      // nhưng là không gian quyết định hoàn toàn độc lập, có vòng đời
      // accept/reject riêng — xem nutrition-decision.engine.ts.
      const nutritionResult = await this.evaluateNutritionForCycle({
        userId,
        goal: ((await resolveCycleGoal(cycle)) ?? profile?.goal ?? null) as any,
        metrics,
        cycleDurationDays,
        now,
        cycle: { cycleIndex: cycle.cycleIndex, startDate: cycle.startDate },
        profile: profile
          ? {
              currentWeight: profile.currentWeight,
              heightCm: profile.heightCm,
              age: profile.age,
              gender: profile.gender,
              activityLevel: profile.activityLevel,
            }
          : null,
      });

      const aiResult = await assessCycleSafe(userId, {
        userId,
        cycle: {
          name: cycle.name,
          goalType: await resolveCycleGoal(cycle),
          cycleIndex: cycle.cycleIndex,
          durationDays: cycle.durationDays,
          startDate: cycle.startDate,
          endDate: cycle.endDate ?? now,
          experienceLevel,
          competesInSport,
        },
        dataQuality: {
          dataQualityScore: metrics.dataQualityScore,
          dataCompletenessScore: metrics.dataCompletenessScore,
          qualityFlags: metrics.inBodyQuality.qualityFlags,
        },
        computedMetrics: metrics,
        decision: {
          value: engineResult.decision,
          confidenceScore: engineResult.confidenceScore,
          recommendedActionScope: engineResult.recommendedActionScope,
        },
        reasonCodes: engineResult.reasonCodes,
        safetyFlags: engineResult.safetyFlags,
        currentPlanSummary: { planId: cycle.planId },
        allowedChanges,
        // Phase 2 — bỏ hẳn (kể cả object rỗng) khi engine dinh dưỡng không chạy/lỗi,
        // để ai-service không bao giờ bị yêu cầu giải thích một quyết định không tồn
        // tại (xem doc của AssessCycleRequestSchema).
        nutrition: nutritionResult
          ? {
              decision: nutritionResult.decision,
              confidence: nutritionResult.confidence,
              signals: nutritionResult.signals as any,
              proposedChanges: nutritionResult.proposedChanges as any,
              reasonCodes: nutritionResult.reasonCodes,
              evidenceIds: nutritionResult.evidenceIds,
              requiresConfirmation: nutritionResult.requiresConfirmation,
            }
          : undefined,
      });

      const updated = await prisma.cycleAssessment.update({
        where: { id: assessmentRow.id },
        data: {
          status: "COMPLETED",
          decision: engineResult.decision,
          confidenceScore: engineResult.confidenceScore,
          dataQualityScore: metrics.dataQualityScore,
          computedMetrics: metrics as any,
          reasonCodes: engineResult.reasonCodes as any,
          conflictingSignals: engineResult.conflictingSignals as any,
          safetyFlags: engineResult.safetyFlags as any,
          recommendedActionScope: engineResult.recommendedActionScope as any,
          aiSummary: aiResult?.summary ?? null,
          proposedChanges: (aiResult?.proposedChanges ?? []) as any,
          // Phase 2 — quyết định dinh dưỡng độc lập, cùng sự kiện đánh giá.
          nutritionDecision: nutritionResult?.decision ?? null,
          nutritionConfidence: nutritionResult?.confidence ?? null,
          nutritionSignals: (nutritionResult?.signals ?? null) as any,
          nutritionProposedChanges: (nutritionResult?.proposedChanges ?? null) as any,
          nutritionReasonCodes: (nutritionResult?.reasonCodes ?? null) as any,
          nutritionEvidenceIds: (nutritionResult?.evidenceIds ?? null) as any,
          nutritionRequiresConfirmation: nutritionResult?.requiresConfirmation ?? false,
          nutritionAiHeadline: aiResult?.nutritionSummary?.headline ?? null,
          nutritionAiExplanation: aiResult?.nutritionSummary?.explanation ?? null,
        },
      });
      void pushCycleAssessmentNotification(userId, cycleId, engineResult.decision).catch(() => {});
      // Có await (khác lệnh đẩy notification ở trên): đây là ghi DB cục bộ một bảng,
      // nhanh, không phải lời gọi ngoài chậm, và caller query GET /:id/audit ngay
      // sau khi hàm này resolve phải thấy dòng đó — race ở đây sẽ làm audit trail
      // kém tin cậy đúng lúc nó phải là nguồn có thẩm quyền. Vẫn bọc try/catch để
      // ghi lỗi không làm hỏng kết quả đánh giá.
      try {
        await prisma.recommendationAudit.create({
          data: {
            userId,
            cycleId,
            assessmentId: updated.id,
            engineVersion: "adaptive-v1",
            decision: engineResult.decision,
            reasonCodes: engineResult.reasonCodes as any,
            metricsSnapshot: metrics as any,
            aiSummary: aiResult?.summary ?? null,
            // Phase 5 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md
            feedbackSignalsUsed: engineResult.feedbackInfluenceApplied,
            feedbackSummarySnapshot: cycleFeedbackSummary as any,
            aiFeedbackAnalysisId: latestFeedbackAnalysis?.id ?? null,
            finalDecisionReasonCodes: engineResult.reasonCodes as any,
            complaintValidity: latestFeedbackAnalysis?.complaintValidity ?? null,
            decisionInfluenceFromFeedback: engineResult.decisionInfluenceFromFeedback,
          },
        });
      } catch (err) {
        logger.warn({ err: (err as Error).message, cycleId }, "[training-cycle] recommendation audit write failed");
      }
      // Phase 2 — một dòng audit RIÊNG cho quyết định dinh dưỡng (dùng lại cùng bảng
      // chung này, engineVersion="nutrition-adaptive-v1" — xem
      // docs/body-state-and-adaptive-planning.md). Tách khỏi dòng audit tập luyện ở
      // trên để câu hỏi "bao nhiêu phần đề xuất dinh dưỡng được người dùng chấp
      // nhận" trả lời được riêng, cùng lý do với doc của bảng audit tập luyện gốc.
      if (nutritionResult) {
        try {
          await prisma.recommendationAudit.create({
            data: {
              userId,
              cycleId,
              assessmentId: updated.id,
              engineVersion: "nutrition-adaptive-v1",
              decision: nutritionResult.decision,
              reasonCodes: nutritionResult.reasonCodes as any,
              metricsSnapshot: nutritionResult.signals as any,
            },
          });
        } catch (err) {
          logger.warn({ err: (err as Error).message, cycleId }, "[training-cycle] nutrition recommendation audit write failed");
        }
      }
      return updated;
    } catch (err) {
      await prisma.cycleAssessment.update({ where: { id: assessmentRow.id }, data: { status: "FAILED" } });
      throw err;
    }
  },

  async listAssessments(cycleId: string, userId: string, page = 1, limit = 20) {
    await this.getCycle(cycleId, userId);
    const skip = (page - 1) * limit;
    const [assessments, total] = await Promise.all([
      prisma.cycleAssessment.findMany({
        where: { cycleId },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.cycleAssessment.count({ where: { cycleId } }),
    ]);
    return { assessments, total, page, limit };
  },

  /** Mô hình diet break / giai đoạn duy trì — trạng thái "còn cách đủ điều kiện
     * bao xa" (2026-09-07), để client thấy tiến độ tới đợt nghỉ TRƯỚC khi
     * evaluateCycle() thật sự đề xuất, thay vì chỉ biết khi nó tình cờ kích hoạt.
     * Chỉ đọc, rẻ (cùng lần duyệt DB mà computeWeeksSinceDeficitPhaseStarted đã
     * làm cho lần đánh giá thật) — tự nó không bao giờ đề xuất hay thay đổi gì. */
  async getDietBreakStatus(cycleId: string, userId: string) {
    const cycle = await this.getCycle(cycleId, userId);
    const thresholdWeeks = cycleThresholds.nutritionAdaptive.dietBreakThresholdWeeks;
    const cycleGoal = await resolveCycleGoal(cycle);
    if (cycleGoal !== "WEIGHT_LOSS") {
      return { applicable: false, weeksSinceDeficitPhaseStarted: null, thresholdWeeks, weeksRemaining: null, eligible: false };
    }
    const weeksSinceDeficitPhaseStarted = await computeWeeksSinceDeficitPhaseStarted(userId, {
      cycleIndex: cycle.cycleIndex,
      startDate: cycle.startDate,
      goal: cycleGoal,
    });
    return {
      applicable: true,
      weeksSinceDeficitPhaseStarted,
      thresholdWeeks,
      weeksRemaining:
        weeksSinceDeficitPhaseStarted != null ? Math.max(0, Math.round((thresholdWeeks - weeksSinceDeficitPhaseStarted) * 10) / 10) : null,
      eligible: weeksSinceDeficitPhaseStarted != null && weeksSinceDeficitPhaseStarted >= thresholdWeeks,
    };
  },

  async getLatestAssessment(cycleId: string, userId: string) {
    await this.getCycle(cycleId, userId);
    const latest = await prisma.cycleAssessment.findFirst({
      where: { cycleId },
      orderBy: { assessmentVersion: "desc" },
    });
    if (!latest) throw { status: 404, message: "No assessment found for this cycle" };
    return latest;
  },

  /** Đánh dấu đề xuất là ACCEPTED — bản thân KHÔNG tạo/kích hoạt plan hay
     * cycle mới (khớp spec: "Không tự động activate plan mới khi người dùng chỉ
     * mở assessment"). Việc mở cycle N+1 với plan mới vẫn là bước tường minh
     * riêng, giống approveDecision cũ ở trên. */
  async acceptRecommendation(cycleId: string, userId: string, assessmentId?: string) {
    return this.reviewRecommendation(cycleId, userId, "ACCEPTED", assessmentId);
  },

  async rejectRecommendation(cycleId: string, userId: string, assessmentId?: string) {
    return this.reviewRecommendation(cycleId, userId, "REJECTED", assessmentId);
  },

  async reviewRecommendation(
    cycleId: string,
    userId: string,
    userDecision: "ACCEPTED" | "REJECTED",
    assessmentId?: string,
  ) {
    await this.getCycle(cycleId, userId);
    const assessment = assessmentId
      ? await prisma.cycleAssessment.findFirst({ where: { id: assessmentId, cycleId } })
      : await prisma.cycleAssessment.findFirst({
          where: { cycleId, status: "COMPLETED" },
          orderBy: { assessmentVersion: "desc" },
        });
    if (!assessment) throw { status: 404, message: "Assessment not found" };
    if (assessment.userDecision !== "PENDING") {
      throw { status: 409, message: "This recommendation has already been reviewed" };
    }
    const reviewed = await prisma.cycleAssessment.update({
      where: { id: assessment.id },
      data: { userDecision, reviewedAt: new Date() },
    });
    // Có await vì cùng lý do với create() trong evaluateCycle — caller kiểm tra
    // audit trail ngay sau khi accept/reject phải thấy nó được cập nhật. Không
    // phải assessment nào cũng có dòng RecommendationAudit tương ứng (vd cái tạo
    // trước khi có tính năng này), nên chỉ cập nhật nếu tìm thấy thay vì làm hỏng
    // cả hành động review.
    try {
      // Lỗi Phase 2 tìm ra nhờ chính test suite của file này: giới hạn theo
      // engineVersion="adaptive-v1" (dòng audit TẬP LUYỆN) — thiếu bộ lọc này thì
      // accept/reject đề xuất tập luyện cũng sẽ ĐÁNH DẤU luôn dòng audit dinh
      // dưỡng độc lập (engineVersion="nutrition-adaptive-v1") là đã review, dù
      // người dùng chưa hề đụng tới đề xuất dinh dưỡng. Xem
      // reviewNutritionRecommendation bên dưới cho cập nhật được giới hạn đúng
      // của vòng đời đó.
      await prisma.recommendationAudit.updateMany({
        where: { assessmentId: assessment.id, engineVersion: "adaptive-v1", userAction: null },
        data: {
          userAction: userDecision === "ACCEPTED" ? "accepted" : "rejected",
          userActionAt: new Date(),
        },
      });
    } catch (err) {
      logger.warn({ err: (err as Error).message, cycleId }, "[training-cycle] recommendation audit update failed");
    }
    return reviewed;
  },

  // ── Phase 2 — Accept/reject đề xuất dinh dưỡng (độc lập với accept/reject tập
  // luyện ở trên; spec §14/§15/§41). Đây là nơi DUY NHẤT trong codebase được tạo
  // phiên bản NutritionGoal mới TỪ một đề xuất thích ứng của AI — bản thân engine
  // chỉ trả đề xuất, không bao giờ ghi. ──
  async acceptNutritionRecommendation(cycleId: string, userId: string, assessmentId?: string) {
    await this.getCycle(cycleId, userId); // ownership check — the CLIENT's own cycle
    return applyNutritionReviewDecision(cycleId, userId, "ACCEPTED", {
      actingUserId: userId,
      actingRole: "CLIENT",
      assessmentId,
    });
  },

  async rejectNutritionRecommendation(cycleId: string, userId: string, assessmentId?: string) {
    await this.getCycle(cycleId, userId);
    return applyNutritionReviewDecision(cycleId, userId, "REJECTED", {
      actingUserId: userId,
      actingRole: "CLIENT",
      assessmentId,
    });
  },

  /**
     * Phase 2 — PT Approve/Modify/Reject đề xuất dinh dưỡng (spec §XXIII/PT
     * workflow §IV). Caller (coach.service.ts) PHẢI đã xác minh quan hệ PT-client
     * đang active trước khi gọi — hàm này chỉ kiểm lại rằng `cycleId` thật sự
     * thuộc `clientUserId` (không tin lời caller về quyền sở hữu), cùng check sở
     * hữu mà đường client ở trên dùng, chỉ khác là dùng id của client thay vì
     * req.user.id.
     *
     * MODIFIED_BY_PT là kết cục riêng, khác ACCEPTED: các số của NutritionGoal
     * được áp lấy từ patch `modifiedGoal` của chính PT, không bao giờ từ
     * `assessment.nutritionProposedChanges` — PT có thể kê số mà AI không hề đề
     * xuất (spec: ví dụ "PT modifies: 2100 kcal" khi AI đề xuất 1900 kcal).
     */
  async ptReviewNutritionRecommendation(
    ptUserId: string,
    clientUserId: string,
    cycleId: string,
    decision: "ACCEPTED" | "REJECTED" | "MODIFIED_BY_PT",
    options?: {
      assessmentId?: string;
      modifiedGoal?: { calories: number; protein: number; carbs: number; fat: number };
      ptNote?: string;
    },
  ) {
    await this.getCycle(cycleId, clientUserId);
    if (decision === "MODIFIED_BY_PT" && !options?.modifiedGoal) {
      throw { status: 400, message: "modifiedGoal (calories/protein/carbs/fat) is required to modify a recommendation" };
    }
    return applyNutritionReviewDecision(cycleId, clientUserId, decision, {
      actingUserId: ptUserId,
      actingRole: "PT",
      assessmentId: options?.assessmentId,
      modifiedGoal: options?.modifiedGoal,
      ptNote: options?.ptNote,
    });
  },

  /**
     * Mô hình diet break / giai đoạn duy trì — PT chủ động kích hoạt
     * (2026-09-07). PT đã có thể đạt CÙNG kết quả cuối qua hành động Modify hiện
     * có (gõ tay calo duy trì, chịu đúng cùng check sàn/macro) — đây thêm một
     * đường thật sự riêng chứ không chỉ là phím tắt UI: nó tạo một assessment
     * PENDING mới thật (assessmentVersion N+1) mà CLIENT vẫn phải accept/reject
     * qua đúng UI review mà mọi đề xuất do thuật toán kích hoạt dùng, thay vì PT
     * đơn phương ghi đè goal như Modify. Cố ý dùng lại
     * computeInitialNutritionPrescription (useMaintenanceOnly) và
     * redistributeMacros — CÙNG công thức mà đường tự động dùng — nên diet break
     * do PT khởi tạo không bao giờ được tính khác với do thuật toán khởi tạo; chỉ
     * KHÁC AI quyết định thời điểm, không bao giờ khác chính các con số.
     *
     * Cố ý KHÔNG đi qua evaluateCycle()/runVersionedAssessment (đó là đánh giá KẾT
     * HỢP tập luyện+dinh dưỡng, có cooldown chống gọi quá dày) — PT xin diet break
     * ngay lúc này không phải là "chạy lại toàn bộ đánh giá cycle", mà là hành
     * động hẹp hơn chỉ về dinh dưỡng, nên hàm này tạo dòng assessment trực tiếp.
     */
  async triggerDietBreakRecommendation(
    _ptUserId: string,
    clientUserId: string,
    cycleId: string,
    note?: string,
  ) {
    const cycle = await this.getCycle(cycleId, clientUserId);
    if (cycle.status !== "ACTIVE") {
      throw { status: 409, message: "Chỉ có thể đề xuất diet break cho chu kỳ đang hoạt động." };
    }
    if ((await resolveCycleGoal(cycle)) !== "WEIGHT_LOSS") {
      throw { status: 409, message: "Diet break chỉ áp dụng cho chu kỳ giảm cân (WEIGHT_LOSS)." };
    }

    const pending = await prisma.cycleAssessment.findFirst({
      where: { cycleId, nutritionUserDecision: "PENDING" },
    });
    if (pending) {
      throw { status: 409, message: "Đã có một đề xuất dinh dưỡng đang chờ xác nhận cho chu kỳ này." };
    }

    const [profile, currentGoal] = await Promise.all([
      fetchUserProfile(clientUserId),
      nutritionRepository.findGoalByUserId(clientUserId),
    ]);
    if (!currentGoal) {
      throw { status: 400, message: "Học viên chưa có mục tiêu dinh dưỡng nào để đề xuất diet break." };
    }
    if (
      !profile ||
      profile.currentWeight == null ||
      profile.heightCm == null ||
      profile.age == null ||
      profile.gender == null ||
      profile.activityLevel == null
    ) {
      throw {
        status: 400,
        message: "Chưa đủ dữ liệu hồ sơ (cân nặng/chiều cao/tuổi/giới tính/mức vận động) để tính calo duy trì.",
      };
    }

    const maintenanceCalories = computeInitialNutritionPrescription({
      weightKg: profile.currentWeight,
      heightCm: profile.heightCm,
      age: profile.age,
      gender: profile.gender,
      goal: "MAINTENANCE",
      activityLevel: profile.activityLevel,
      experienceLevel: null,
      useMaintenanceOnly: true,
    }).maintenanceCalories;

    if (maintenanceCalories <= currentGoal.calories) {
      throw {
        status: 409,
        message: "Mục tiêu hiện tại đã ở mức bằng hoặc cao hơn calo duy trì ước tính — không có gì để đề xuất nghỉ.",
      };
    }

    const proposedChanges = redistributeMacros(
      { calories: currentGoal.calories, protein: currentGoal.protein, carbs: currentGoal.carbs, fat: currentGoal.fat },
      maintenanceCalories,
      profile.currentWeight,
    );

    const lastVersion = await prisma.cycleAssessment.findFirst({
      where: { cycleId },
      orderBy: { assessmentVersion: "desc" },
      select: { assessmentVersion: true },
    });
    const nextVersion = (lastVersion?.assessmentVersion ?? 0) + 1;

    const assessment = await prisma.cycleAssessment.create({
      data: {
        cycleId,
        assessmentVersion: nextVersion,
        status: "COMPLETED",
        nutritionDecision: "PROPOSE_DIET_BREAK",
        nutritionConfidence: "HIGH",
        nutritionProposedChanges: proposedChanges as any,
        nutritionReasonCodes: [DIET_BREAK_REASON_CODE_PT_INITIATED] as any,
        nutritionAiHeadline: "PT đề xuất nghỉ diet break",
        nutritionAiExplanation:
          note && note.trim().length > 0
            ? `PT của bạn đề xuất một khoảng nghỉ ở mức calo duy trì. Ghi chú từ PT: ${note.trim()}`
            : "PT của bạn đề xuất một khoảng nghỉ ở mức calo duy trì, dựa trên đánh giá trực tiếp — đây không phải dấu hiệu thất bại, mà là một phần có kế hoạch của quá trình giảm cân.",
        nutritionUserDecision: "PENDING",
        nutritionRequiresConfirmation: true,
      },
    });

    // Audit + thông báo cho client là việc của coach.service.ts với mọi hành động
    // dinh dưỡng khác của PT (approve/reject/modify) — giữ nhất quán với cách
    // chia đó thay vì lặp lại ở đây.
    return assessment;
  },

  /** Nhật ký tương tác chỉ đọc của các đề xuất trong cycle — xem
     * docs/TRAINING_CYCLE_DECISION_ENGINE.md §4. Quyền sở hữu được đảm bảo qua
     * getCycle (404 nếu cycle không thuộc người gọi). */
  async listRecommendationAudits(cycleId: string, userId: string) {
    await this.getCycle(cycleId, userId);
    return prisma.recommendationAudit.findMany({
      where: { cycleId },
      orderBy: { presentedAt: "desc" },
    });
  },
};
