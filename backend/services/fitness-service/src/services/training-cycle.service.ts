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

/** Best-effort Redis cache invalidation — never fails the caller if Redis is down. */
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

/** Truncates to UTC midnight of the same calendar day — matches how
 * WorkoutSchedule.date is stored (date-only, no time-of-day). Using the raw
 * `new Date()`/`new Date(startDate)` instant (with hour/minute) as the cycle
 * start previously excluded that SAME DAY's already-logged sessions from
 * adherence queries (`date >= startDate`), since a schedule row stored at
 * 00:00:00 sits before a start instant captured mid-day. */
function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** Prisma error shape for a unique-constraint violation (P2002), without a
 * hard dependency on @prisma/client's error class export. */
function isUniqueConstraintError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "P2002";
}

function weekOfCycle(startDate: Date, asOf: Date): number {
  const days = Math.floor((asOf.getTime() - startDate.getTime()) / 86_400_000);
  return Math.max(1, Math.floor(days / 7) + 1);
}

/**
 * Roadmap P3.4 "Training consistency and adherence" — builds the per-day
 * inputs `aggregateCycleAdherence` (cycle-adherence.util.ts) needs, over
 * the cycle's own FULL planned window (`cycle.startDate` to
 * `cycle.endDate` — deliberately not capped at "today" the way
 * `getCycleReport`'s existing `windowEnd` is for nutrition, since a
 * `planned` (upcoming) session is by definition still in the future).
 * Reuses `classifyDayState` (P3.2, activity-heatmap.util.ts) UNCHANGED,
 * per real calendar day — same reschedule-source-vs-destination logic
 * Activity Heatmap already proved correct, applied here to one cycle's
 * date range instead of an arbitrary [from,to].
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
 * Roadmap P3.5 "Planned vs actual training volume" — builds the two
 * flat input arrays `computePlannedVsActual` (planned-vs-actual.util.ts)
 * needs, from real DB rows. Scoped to schedule rows that (a) have real
 * logged data (COMPLETED or PARTIALLY_COMPLETED — §25: "completed
 * sessions") and (b) actually link back to a real plan day
 * (`programDayId`) and a real logged workout (`workoutId`) — a manually
 * logged ad-hoc session with no plan link has nothing to compare
 * against and is correctly excluded (matches
 * `computePlannedVsActual`'s own "only plan-anchored exercises" rule).
 * "Actual" is deliberately scoped to ONLY these same sessions' own
 * logged sets (never the user's other, unrelated logged workouts for
 * the same exercise) — keeps the comparison apples-to-apples.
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

  // One occurrence per (schedule row x planned exercise) — a program day
  // reused across N real sessions this cycle correctly contributes N
  // occurrences, not 1.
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

async function buildRollingSummary(
  userId: string,
  planId: string | null,
  startDate: Date,
  asOf: Date,
  goal: string | null,
) {
  const [adherence, workoutMetrics, inBodySeries] = await Promise.all([
    computeAdherence(userId, planId, startDate, asOf),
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

// Row shape returned by the raw-SQL reads below — mirrors CycleAssessment's
// Prisma type plus the Phase 2 (PT nutrition workflow) columns, which the
// generated Prisma Client on this machine does not yet know about (raw SQL
// used deliberately here — see nutrition.repository.ts for the same,
// pre-existing pattern in this codebase for exactly this kind of
// column-ahead-of-generate situation).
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
 * Diet-break modeling (2026-09-07) — see cycle-thresholds.config.ts's
 * dietBreakThresholdWeeks doc comment for the research this is grounded
 * in. Walks back through consecutive prior WEIGHT_LOSS-goal cycles (by
 * cycleIndex) to find the start of the user's current unbroken deficit
 * run, then checks whether a diet-break proposal was accepted anywhere
 * inside that window — if so, the break's own start date is the more
 * recent (and correct) reference point, not the original cut's start.
 * Returns null for a non-WEIGHT_LOSS cycle (evaluateNutritionAdaptive
 * itself never proposes a diet break outside WEIGHT_LOSS regardless, but
 * this avoids the DB walk entirely for the common case).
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

  // A diet-break's own NutritionGoal version is created via the normal
  // ACCEPTED path (see applyNutritionReviewDecision) and always carries
  // sourceAssessmentId — find the most recent one (if any) whose
  // assessment actually proposed the break, not just any accepted goal.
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
 * Shared core for both the client's own accept/reject
 * (trainingCycleService.acceptNutritionRecommendation/reject...) and a PT's
 * Approve/Modify/Reject (trainingCycleService.ptReviewNutritionRecommendation)
 * — callers are responsible for authorization (client: cycle ownership; PT:
 * active PT-client relationship + cycle ownership against the CLIENT's id).
 * This function only knows "who is claiming this review and under what
 * role", never re-derives authorization itself.
 *
 * Atomic conditional claim (spec §28/§29/Phase 2 §XII — idempotent apply,
 * no double-application under concurrency, and a PT action can never be
 * silently clobbered by a stale client accept or vice versa): the WHERE
 * clause re-checks nutrition_user_decision='PENDING' at the database
 * level, so two concurrent review attempts on the SAME assessment — from
 * the client, from a PT, or both — cannot both "win"; whichever commits
 * first flips the row out of PENDING and the loser's UPDATE affects 0 rows.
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

  // Safety-floor audit (2026-09-07) — validate a PT's own typed numbers
  // BEFORE the atomic claim below, never after: this row can only ever be
  // claimed (flipped out of PENDING) once, so a validation failure after
  // the claim would leave the assessment permanently un-reviewable — a PT
  // typo would brick the client's ability to ever act on this
  // recommendation again. See assertCalorieFloor's doc comment for the
  // three-way safety-floor inconsistency this (and the same check inside
  // the MODIFIED_BY_PT branch below) closes.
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
    // The PT's own numbers — never assessment.nutritionProposedChanges
    // (spec: a PT can prescribe something the AI never proposed at all).
    // Already validated (macro consistency + safety floor) above, BEFORE
    // the atomic claim — see the comment there for why order matters.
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
 * An ACTIVE cycle must belong to the user's active roadmap phase when one exists — workout.service's
 * resolveScheduleTrainingCycleId refuses to schedule into it otherwise (409 "does not belong to the active roadmap
 * phase"). The roadmap's own paths (activatePhase, advanceRoadmap) and the schedule path already attach the phase;
 * the generic POST /training-cycles, DRAFT activation and the nutrition bootstrap did not, which left a phase-less
 * ACTIVE cycle on AWS DEV (2026-11-19, created right after the previous cycle was ANALYZED) and blocked every AI-plan
 * save with a 500. This attaches the phase the same way workout.service does. No-op when the cycle is not ACTIVE,
 * already has a phase, or the user has no active roadmap phase.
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
  // Only numbered cycles count: Postgres sorts NULL first in DESC order, so an unnumbered row would restart at 1.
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
   * startCycle + linkCycleToActiveRoadmapPhase in one transaction. Use this from any entry point that is NOT itself
   * roadmap-aware (the generic POST /training-cycles, the nutrition bootstrap), so a user on a roadmap never ends up
   * with an ACTIVE cycle outside the active phase.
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

  /** Backward-compatible: called with just (userId, planId, startDate,
   * durationDays) this behaves EXACTLY as before (creates and immediately
   * activates). Passing `extra.status: "DRAFT"` is new — creates without
   * activating, for the new POST /:id/start flow. */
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

    // Date-only, not an instant — see startOfUtcDay's doc comment. Using the
    // raw instant here excluded the cycle's own start-day sessions from
    // every subsequent adherence/metrics query. With no explicit startDate
    // the label is today in the app's timezone, not the server's UTC day.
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

    // Snapshot baseline/target metrics only at the moment the cycle actually
    // activates — a DRAFT cycle hasn't started yet (mirrors the existing
    // startInbodyId: null-for-DRAFT rule just above) and gets its snapshot
    // later, in startDraftCycle, at real activation time.
    const baselineMetrics =
      requestedStatus === "ACTIVE"
        ? buildCycleBaselineMetrics(startInBody, profile?.currentWeight)
        : null;
    // extra.targetMetrics (caller/PT-supplied) always wins when present;
    // otherwise fall back to snapshotting the profile's current goal.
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
      // The findFirst check above is a fast-path/nice-error only — it does
      // NOT close the race window (two concurrent requests can both pass it
      // before either commits). The actual guarantee is the DB's partial
      // unique index on (user_id) WHERE status='ACTIVE' AND archived_at IS
      // NULL (see migration add_training_cycle_active_unique_constraint):
      // the loser's insert hits P2002 here and is turned into the same
      // clean 409 instead of a raw 500, so two simultaneous "start cycle"
      // requests always end with exactly one ACTIVE cycle.
      if (requestedStatus === "ACTIVE" && isUniqueConstraintError(err)) {
        throw { status: 409, message: "An active training cycle already exists" };
      }
      throw err;
    }
  },

  /** DRAFT -> ACTIVE transition — sets startDate/endDate/startInbodyId at
   * the moment of activation (not at creation time), since a DRAFT cycle
   * may sit unstarted for a while. */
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
    // A DRAFT cycle may already carry caller-supplied targetMetrics from
    // creation time (see startCycle) — only snapshot from the profile goal
    // here if it doesn't.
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
        // a DRAFT activated while a roadmap runs joins its active phase (see linkCycleToActiveRoadmapPhase)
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
   * Explicit user-initiated abandonment — distinct from completeCycle's
   * INSUFFICIENT_DATA outcome. "Kết thúc chu kỳ" (completeCycle) still
   * represents the user asking for an evaluation attempt, which is gated on
   * data sufficiency; cancelCycle is for a user who wants to abandon the
   * cycle outright with NO evaluation attempted at all, regardless of how
   * much data exists (e.g. started by mistake, changed plans, changed
   * their mind). Never computes progressSignals, never calls the AI.
   * A DRAFT cycle can also be cancelled (abandoned before ever activating).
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
   * Soft-deletes a cycle (sets archivedAt, never a real row delete — keeps
   * CycleAssessment/CycleSessionFeedback/CycleInBodyLink history intact for
   * audit, same reasoning as ai-service's archivePlan/archiveNutritionPlan).
   * Excluded from listCycles/getActiveCycle (and the ACTIVE-duplicate guard
   * in startCycle/startDraftCycle) once archived, but still directly
   * fetchable via getCycle/:id — same as the plan precedent. Idempotent:
   * archiving an already-archived cycle returns the existing archivedAt
   * instead of erroring.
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

  /** Rolling metrics for the ACTIVE cycle, computed fresh (not the cached final summary). */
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
    );

    return { cycle, summary };
  },

  /**
   * Closes the cycle: computes final rolling summary + deterministic
   * progressSignals, sets COMPLETED. Then fires the AI analysis call
   * WITHOUT blocking the response (can take tens of seconds) — the row
   * moves to ANALYZED once it resolves, or stays COMPLETED with an
   * aiFallback decision if the call fails. Callers should poll
   * GET /training-cycles/:id for the ANALYZED transition.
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

    const rolling = await buildRollingSummary(userId, cycle.planId, cycle.startDate, now, await resolveCycleGoal(cycle));

    // Data-sufficiency gate — mirrors the newer /evaluate flow's
    // CYCLE_TOO_SHORT / TOO_FEW_COMPLETED_SESSIONS gates (cycle-decision.engine.ts),
    // applied here too since this legacy path previously had NO minimum-data
    // check at all and would confidently classify PROGRESSING/PLATEAU/DECLINING
    // (and trigger a real AI analysis + recommendation) even for a cycle closed
    // same-day with 0 completed sessions. Closing early is still allowed (the
    // cycle still moves to a closed state) — only the confident progress
    // classification and AI call are suppressed.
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

    // Unified path (Phase 7): closing a cycle now runs the SAME Adaptive
    // Decision Engine as POST /:id/evaluate (computeCycleMetrics ->
    // runDecisionEngine -> assessCycleSafe explanation -> versioned
    // CycleAssessment), instead of the old standalone
    // classifyProgress()+analyzeCycleSafe() 3-way pipeline. This makes
    // "close a cycle" and "evaluate a cycle" converge on one deterministic
    // engine and one audit trail (RecommendationAudit), so a route/UI built
    // against either endpoint sees consistent decisions. Legacy
    // classifyProgress/runAnalysis/analyzeCycleSafe are kept (not deleted)
    // since nothing else in this file calls completeCycle a second way, but
    // they're no longer reachable from either production flow — see the
    // deprecation note on runAnalysis below.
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
   * @deprecated Superseded by runVersionedAssessment (the Adaptive Decision
   * Engine), which completeCycle() now calls directly. Kept in place,
   * unused by any route, only in case older analysis payloads/tests still
   * reference this shape — do not wire this back into completeCycle().
   * Calls ai-service, then persists the decision.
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
      // ai-service unreachable/failed — deterministic fallback mapping, no LLM involved.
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

  /** Phase 3 of docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — deterministic
   * session-feedback rollup for a cycle. Computed fresh on every call (cheap,
   * pure function of current data) and persisted as the latest snapshot. */
  async getSessionFeedbackSummary(cycleId: string, userId: string) {
    await this.getCycle(cycleId, userId); // ownership check, 404s if not found/not owned
    return cycleFeedbackAggregator.computeAndPersist(cycleId);
  },

  /** User approves a decision — records the plan for cycle N+1 (opening it is a separate call). */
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

  // ── Adaptive Training Cycle Evaluation additions below ──────────────────

  /** Links an InBody entry to a cycle once the user confirms it should
   * count toward this cycle's trend (spec event flow: "inbody.created ->
   * link with active cycle if user confirms -> invalidate progress
   * cache"). Idempotent — linking the same entry twice is a no-op, not an
   * error, since @@unique([cycleId, inbodyEntryId]) would otherwise 500. */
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
   * Quick post-session readiness/RPE/pain capture, upserted per
   * WorkoutSchedule (1:1, @@unique on workoutScheduleId) — feeds the
   * Decision Engine's pain-safety flags and this report's training-load/
   * monotony section (Foster, 1998). Ownership is checked through the
   * WorkoutSchedule itself (userId), not just the cycle, since the schedule
   * is the thing the user actually completed.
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

  /** All InBody entries relevant to a cycle's body-composition trend:
   * explicit CycleInBodyLink rows plus the cycle's own start/end snapshots
   * (deduplicated) — so quality/trend analysis works even before a user has
   * ever used the new "link an entry to this cycle" feature. */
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

  /** Phase 2 — runs the Adaptive Nutrition Decision Engine for a cycle
   * evaluation, reusing the SAME CycleMetricsResult already computed for
   * the training decision (no duplicate metrics fetch). Deliberately
   * fetches its OWN recent InBody window via fetchInBodySeries (not the
   * narrower collectCycleInBodyEntries result, which is only the
   * explicitly cycle-linked entries) — weight-trend.util.ts needs a
   * genuine rolling recent window regardless of which entries a user
   * happened to manually link to this cycle. Returns null (never throws)
   * on any lookup failure — a nutrition-evaluation problem must never fail
   * the training assessment it's computed alongside. */
  async evaluateNutritionForCycle(params: {
    userId: string;
    goal: "WEIGHT_LOSS" | "MUSCLE_GAIN" | "MAINTENANCE" | "ATHLETIC_PERFORMANCE" | null;
    metrics: CycleMetricsResult;
    cycleDurationDays: number;
    now: Date;
    /** Diet-break modeling (2026-09-07) — both optional and independently
     * null-safe so every EXISTING caller (there weren't any others at the
     * time this was added, but the pattern matches this file's other
     * optional-signal params) keeps working with no diet-break signal at
     * all, which just means evaluateNutritionAdaptive never proposes one. */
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
      // Reuses the exact same BMR/TDEE formula the initial bootstrap
      // prescription used (see nutrition-bootstrap.engine.ts) — a fresh
      // maintenance-calorie estimate, never a stale/cached one, computed
      // only when there's enough profile data to do so safely (missing
      // any field here simply means no diet-break gets proposed, same
      // "never guess" rule the bootstrap engine's own missing-fields
      // check already applies).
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

      // targetWeightKg isn't actually read by evaluateNutritionAdaptive
      // today (goal-specific rules key off the trend rate, not a direct
      // distance-to-target calculation) — kept in the input type for the
      // explanation layer / future use, resolved from the profile the
      // caller already fetched rather than a second lookup here.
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

  /** Latest COMPLETED assessment decision for each of the user's most
   * recent prior cycles (most-recent-first) — feeds the Decision Engine's
   * REBUILD "two consecutive missed cycles" rule. Cycles that never got a
   * new-style assessment are skipped (not backfilled from the legacy
   * 3-state `decision` column — a false negative here is the safe
   * direction, it just delays REBUILD from firing until real history
   * accumulates under the new system). */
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

  /** Cached rolling progress for a specific cycle (by id, not just the
   * active one) using the richer Phase-1 metrics engine. Redis-cached with
   * a short TTL, invalidated on new workout completions / InBody links. */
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
   * Full "what happened during this cycle" report — workout sessions
   * completed/missed (with per-session readiness/RPE/pain feedback) and
   * nutrition adherence (protein/calories/carbs/fat actually logged via
   * NutritionMealCompletion vs. the user's NutritionGoal), plus the
   * already-computed body-composition/progress summary. All same-service
   * data (no cross-service calls needed, unlike InBody), so this is a
   * synchronous read, not cached — meant to be opened on demand from cycle
   * history, not polled.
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
    // Any non-COMPLETED status (SKIPPED, CANCELLED, PARTIALLY_COMPLETED,
    // NOT_STARTED/IN_PROGRESS left stale) for a session whose date has
    // already passed counts as missed — deliberately not distinguishing
    // *why* it wasn't completed, since the Decision Engine only needs
    // "did the user do the planned session or not".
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

    // Protein per kg bodyweight, evidence-based range (not just the user's
    // own configurable NutritionGoal): meta-analyses on resistance-trained
    // adults converge on ~1.6-2.2 g/kg/day for hypertrophy, with diminishing
    // returns above that (Morton et al. 2018, Nutrition Reviews 2021 dose-
    // response review). Uses the cycle's own most recent InBody weight
    // (already in cycle.summary.inBodySeries), not a live cross-service
    // call — same reasoning as the rest of this report.
    const PROTEIN_EVIDENCE_RANGE_G_PER_KG = { min: 1.6, max: 2.2 };
    const inBodySeriesForWeight = ((cycle.summary as any)?.inBodySeries ?? []) as Array<{ date: string; weight: number }>;
    const latestKnownWeight =
      inBodySeriesForWeight.length > 0 ? inBodySeriesForWeight[inBodySeriesForWeight.length - 1].weight : null;
    const proteinPerKg =
      avgProtein != null && latestKnownWeight ? Math.round((avgProtein / latestKnownWeight) * 100) / 100 : null;

    // Session training load (sRPE x duration) and Foster monotony/strain —
    // day-to-day variability of training load within each 7-day block.
    // Monotony >= 2.0 is the widely-cited threshold associated with
    // elevated overtraining/illness/injury risk (Foster, 1998; confirmed in
    // later training-load-monitoring literature). Only computed for
    // sessions that have BOTH a logged sessionRpe and a recorded duration —
    // no invented data for sessions missing either.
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

    // Week-over-week training-volume spikes, reusing the already-computed
    // volumeByWeek (no recompute) — large sudden jumps are the same
    // underlying concern training-load-monitoring guidelines flag via
    // acute:chronic workload ratio, kept here as a simple informational
    // week-over-week delta rather than a clinical claim.
    const volumeByWeek = ((cycle.summary as any)?.volumeByWeek ?? []) as Array<{ week: number; totalVolumeKg: number }>;
    const volumeWeekOverWeekPct = volumeByWeek.map((w, i) => {
      if (i === 0) return { week: w.week, changePct: null as number | null };
      const prev = volumeByWeek[i - 1].totalVolumeKg;
      if (!prev) return { week: w.week, changePct: null as number | null };
      return { week: w.week, changePct: Math.round(((w.totalVolumeKg - prev) / prev) * 100) };
    });
    const rapidVolumeIncrease = volumeWeekOverWeekPct.some((w) => w.changePct != null && w.changePct > 50);

    const totalDueSessions = completedSessions.length + missedSessions.length;

    // Roadmap P3.4 "Training consistency and adherence" — the richer
    // planned/completed/rescheduled/missed breakdown, built from the exact
    // same `schedules` rows already fetched above (zero extra query).
    // `completed`/`missed`/`upcoming`/`completionRate` above are left
    // UNCHANGED (existing callers keep working) — this is purely additive.
    const adherenceDays = buildCycleAdherenceDays(schedules, cycle.startDate, cycle.endDate, now);
    const adherenceBreakdown = aggregateCycleAdherence(adherenceDays);
    const rescheduledSessions = schedules
      .filter((s) => s.originalPlannedDate)
      .map((s) => ({ from: s.originalPlannedDate as Date, to: s.date, status: s.status }));

    // Roadmap P3.5 "Planned vs actual training volume" — mode-aware
    // (§25's own explicit warning against a blanket "volume = kg × reps"),
    // built from the current program/cycle plan and completed sessions.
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
        // Roadmap P3.4 — §24's own "planned / completed / rescheduled /
        // missed" breakdown, over the cycle's FULL window (incl. future
        // planned sessions, unlike the fields above). `adherencePct` can
        // legitimately differ from `completionRate` above: completionRate
        // is completed/(completed+missed) with NO reschedule visibility
        // (a rescheduled-then-completed session just silently counts as
        // completed, a rescheduled-then-still-pending one just vanishes
        // from both numerator and denominator); adherencePct is
        // completed/(completed+partial+missed+rescheduled) — every
        // session that has already had its moment, reschedules included.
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
      // Roadmap P3.5 "Planned vs actual training volume" — scoped to
      // exercises that were actually part of the plan (§25: "Use current
      // program/cycle plan and completed sessions"); mode-gated per
      // exercise (never one blended "volume" number across modes — see
      // planned-vs-actual.util.ts's own doc comment).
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
   * The new richer evaluation flow: deterministic metrics (Phase 1) ->
   * Decision Engine (Phase 2) -> LLM explanation only (Phase 3, ai-service
   * /ai/assess-cycle) -> persisted as a versioned CycleAssessment. Runs
   * SYNCHRONOUSLY (unlike the legacy /complete's fire-and-forget) since
   * this is a deliberate, on-demand user action expecting a fresh result,
   * not an automatic side effect of closing a cycle.
   *
   * Idempotent by (cycleId, assessmentVersion): if an evaluation is already
   * PENDING for this cycle, returns it immediately rather than starting a
   * second concurrent computation. The @@unique([cycleId, assessmentVersion])
   * DB constraint is the final safety net for the remaining race window.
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
   * Shared Adaptive Decision Engine runner (Phase 7 unification) — the ONE
   * place that calls computeCycleMetrics -> runDecisionEngine ->
   * assessCycleSafe -> persists a versioned CycleAssessment + audit row.
   * Called from both evaluateCycle() (POST /:id/evaluate, on an ACTIVE or
   * already-closed cycle) and completeCycle() (POST /:id/complete, right
   * after a cycle is closed) so "close a cycle" and "evaluate a cycle"
   * always produce the exact same kind of decision, from the exact same
   * engine, with the exact same audit trail — never two divergent
   * classifiers for what is conceptually one decision.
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

      // Fetched fresh (not snapshotted at cycle start) since the user may
      // only set this after the cycle began — always an explicit "UNKNOWN"
      // to the Decision Engine/AI-service prompt when unset, never silently
      // defaulted to BEGINNER or inferred as INTERMEDIATE (see
      // docs/USER_LEVEL_PERSONALIZATION_PLAN.md §0: advanced-technique
      // suggestions and progression-readiness calls must never be made
      // while experience level is unverified).
      const profile = await fetchUserProfile(userId);
      const experienceLevel = (profile?.experienceLevel ?? "UNKNOWN") as
        | "BEGINNER"
        | "INTERMEDIATE"
        | "ADVANCED"
        | "UNKNOWN";
      const competesInSport = profile?.competesInSport === true;

      // Phase 5 of docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — the
      // deterministic feedback summary always gets computed/refreshed here
      // (cheap, no AI call); the AI interpretation is NOT triggered
      // automatically — reuses whatever the most recent explicit
      // POST /:id/feedback-analysis produced, if any, so evaluate() never
      // pays for a surprise extra LLM round-trip. Absence of a recent
      // analysis just means the engine falls back to its rule-based-only
      // feedback gating (still functional — see cycle-decision.engine.ts).
      // computeAndPersist's return type is the loosely-typed Prisma row
      // (JSON columns come back as `JsonValue`); the cast back to the
      // pure result shape is safe since every JSON field was itself
      // written from that same shape a few lines above in the aggregator.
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

      // Phase 2 — Adaptive Nutrition Decision Engine, evaluated at the same
      // touchpoint as the training decision above (same window, same
      // profile fetch already in hand) but a fully independent decision
      // space and accept/reject lifecycle — see nutrition-decision.engine.ts.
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
        // Phase 2 — omit entirely (not even an empty object) when the
        // nutrition engine didn't run/failed, so ai-service never gets
        // asked to explain a decision that doesn't exist (see
        // AssessCycleRequestSchema's doc comment).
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
          // Phase 2 — independent nutrition decision, same evaluation event.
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
      // Awaited (unlike the notification push above): this is a fast,
      // single-table local DB write, not a slow external call, and a caller
      // querying GET /:id/audit right after this resolves must see the row
      // — a race here would make the audit trail unreliable exactly when
      // it's supposed to be authoritative. Still wrapped in try/catch so a
      // write failure never fails the evaluation result itself.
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
            // Phase 5 of docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md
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
      // Phase 2 — a SEPARATE audit row for the nutrition decision (reuses
      // this same generic table, engineVersion="nutrition-adaptive-v1" —
      // see docs/body-state-and-adaptive-planning.md). Independent from the
      // training audit row above so "what fraction of nutrition proposals
      // do users accept" is answerable on its own, same rationale as the
      // original training audit table's own doc comment.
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

  /** Diet break / maintenance-phase modeling — "how close am I to eligible"
   * status (2026-09-07), so the client can see progress toward a break
   * BEFORE evaluateCycle() actually proposes one, rather than only finding
   * out once it happens to fire. Read-only, cheap (same DB walk
   * computeWeeksSinceDeficitPhaseStarted already does for the real
   * evaluation) — never itself proposes or changes anything. */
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

  /** Marks the recommendation ACCEPTED — does NOT itself create/activate a
   * new plan or cycle (matches spec: "Không tự động activate plan mới khi
   * người dùng chỉ mở assessment"). Actually opening cycle N+1 with a new
   * plan remains a separate, explicit step, same as the legacy
   * approveDecision above. */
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
    // Awaited for the same reason as the create() in evaluateCycle — a
    // caller checking the audit trail right after accepting/rejecting must
    // see it reflected. Not every assessment necessarily has a matching
    // RecommendationAudit row (e.g. one created before this feature
    // existed), so this only updates if one is found rather than failing
    // the whole review action.
    try {
      // Phase 2 bug found via this file's own test suite: scoped to
      // engineVersion="adaptive-v1" (the TRAINING audit row) — without this
      // filter, accepting/rejecting the training recommendation would ALSO
      // silently mark the independent nutrition audit row (engineVersion=
      // "nutrition-adaptive-v1") as reviewed, even though the user never
      // touched the nutrition recommendation at all. See
      // reviewNutritionRecommendation below for that lifecycle's own
      // correctly-scoped update.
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

  // ── Phase 2 — Nutrition recommendation accept/reject (independent from
  // the training accept/reject above; spec §14/§15/§41). This is the ONLY
  // place in the codebase allowed to create a new NutritionGoal version
  // FROM an AI-adaptive proposal — the engine itself only ever returns a
  // recommendation, never writes. ──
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
   * Phase 2 — PT-facing nutrition recommendation Approve/Modify/Reject
   * (spec §XXIII/PT workflow §IV). Callers (coach.service.ts) MUST already
   * have verified an active PT-client relationship before calling this —
   * this function only re-verifies that `cycleId` actually belongs to
   * `clientUserId` (never trusts the caller's claim about ownership), the
   * same ownership check the client-facing path above uses, just against
   * the client's id instead of `req.user.id`.
   *
   * MODIFIED_BY_PT is a distinct outcome from ACCEPTED: the applied
   * NutritionGoal's numbers come from the PT's own `modifiedGoal` patch,
   * never from `assessment.nutritionProposedChanges` — a PT can prescribe
   * numbers the AI never proposed at all (spec: "PT modifies: 2100 kcal"
   * example, an AI proposal of 1900 kcal).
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
   * Diet break / maintenance-phase modeling — PT-initiated trigger
   * (2026-09-07). A PT could already achieve the SAME end result today via
   * the existing Modify action (type in maintenance calories by hand,
   * subject to the exact same floor/macro checks) — this adds a real,
   * distinct path rather than only a UI shortcut: it creates a genuine new
   * PENDING assessment (assessmentVersion N+1) the CLIENT still has to
   * accept/reject through the exact same review UI every algorithm-
   * triggered proposal uses, rather than the PT unilaterally overwriting
   * the goal outright the way Modify does. Deliberately reuses
   * computeInitialNutritionPrescription (useMaintenanceOnly) and
   * redistributeMacros — the SAME formulas the automatic path uses — so a
   * PT-initiated break is never computed differently from an algorithm-
   * initiated one; only WHO decided the timing differs, never the numbers
   * themselves.
   *
   * Deliberately does NOT go through evaluateCycle()/runVersionedAssessment
   * (that's the training+nutrition COMBINED evaluation, cooldown-gated
   * against being called too often) — a PT asking for a diet break right
   * now is not "please re-run the whole cycle evaluation", it's a narrower,
   * nutrition-only action, so this creates the assessment row directly.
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

    // Audit + client notification are coach.service.ts's job for every
    // other PT nutrition action (approve/reject/modify) — this stays
    // consistent with that split rather than duplicating it here.
    return assessment;
  },

  /** Read-only interaction log for a cycle's recommendations — see
   * docs/TRAINING_CYCLE_DECISION_ENGINE.md §4. Ownership enforced via
   * getCycle (404s if the cycle isn't the caller's). */
  async listRecommendationAudits(cycleId: string, userId: string) {
    await this.getCycle(cycleId, userId);
    return prisma.recommendationAudit.findMany({
      where: { cycleId },
      orderBy: { presentedAt: "desc" },
    });
  },
};
