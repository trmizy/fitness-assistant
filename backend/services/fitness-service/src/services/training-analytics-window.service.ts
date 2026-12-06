/**
 * Phase 4.1 — phân tích tập luyện theo cửa sổ trượt (docs/ai-product/phase4-1-training-coach-state.md).
 *
 * KHÔNG phải engine phân tích mới. Mọi con số ở đây do chính các hàm mà báo cáo TrainingCycle đã dùng
 * tạo ra (computeAdherence, computeWorkoutMetrics, computeExerciseProgression,
 * computePerformanceConsistencyScore, computeFatigueRecoveryMetrics) — tham số "cycleStart" của chúng vốn
 * chỉ là mốc đầu cửa sổ. Module này chỉ (a) chọn cửa sổ, (b) gắn các trạng thái chất lượng dữ liệu tường
 * minh và (c) áp cycleThresholds SẴN CÓ để phát ra các tín hiệu tất định.
 *
 * Không LLM, không cache, không ghi.
 */
import { prisma } from "../repositories/prisma";
import { cycleThresholds } from "../config/cycle-thresholds.config";
import {
  computeAdherence,
  computeWorkoutMetrics,
  type AdherenceMetric,
  type RirTrend,
  type RpeTrend,
  type VolumeWeek,
} from "./training-cycle-metrics.service";
import {
  computeExerciseProgression,
  computeFatigueRecoveryMetrics,
  computePerformanceConsistencyScore,
} from "./cycle-metrics.engine";

export type TrainingDataQuality =
  | "SUFFICIENT"
  | "PARTIAL"
  | "INSUFFICIENT_HISTORY"
  | "NO_DATA"
  | "STALE";

export const TRAINING_WINDOW_DEFAULT_DAYS = 28;
export const TRAINING_WINDOW_MIN_DAYS = 7;
export const TRAINING_WINDOW_MAX_DAYS = 90;

export interface TrainingWindowAdherence {
  /** NO_SCHEDULE: không có dòng WorkoutSchedule nào trong cửa sổ (không có mẫu số).
     * Không bao giờ hiển thị thành 0%. */
  state: "NO_SCHEDULE" | "MEASURED";
  scheduledSessions: number;
  completedSessions: number;
  /** Cùng định nghĩa với missedSessionCount của báo cáo cycle: đã lên lịch − đã hoàn thành
     * (gồm các dòng SKIPPED/CANCELLED/NOT_STARTED có ngày <= bây giờ). null khi NO_SCHEDULE. */
  missedSessions: number | null;
  /** 0..1, null khi NO_SCHEDULE. */
  completionRate: number | null;
  dataQuality: TrainingDataQuality;
}

export interface TrainingWindowFrequency {
  completedPerWeek: number | null;
  scheduledPerWeek: number | null;
  /** Số ngày lịch riêng biệt có >=1 set hoàn thành đã log. */
  trainingDaysLogged: number;
  /** 0..1 từ computePerformanceConsistencyScore (CV volume theo tuần); null khi có dưới 2 tuần. */
  weeklyVolumeConsistency: number | null;
  dataQuality: TrainingDataQuality;
}

export interface TrainingWindowVolume {
  /** Σ tạ×rep (kg) trên các set hoàn thành có đủ cả hai giá trị. Cùng cơ sở với báo cáo cycle. */
  totalVolumeLoadKg: number;
  /** Mỗi nhóm cơ được kích hoạt nhận toàn bộ tải của set (ngữ nghĩa engine hiện có —
     * các nhóm không bị chia, nên các giá trị theo nhóm không cộng lại bằng tổng). */
  byMuscleGroupKg: Record<string, number>;
  byWeek: VolumeWeek[];
  volumeTrendPercent: number | null;
  completedSetCount: number;
  /** Các set hoàn thành có đóng góp vào volume (có cả tạ lẫn rep). */
  loadedSetCount: number;
  dataQuality: TrainingDataQuality;
}

export interface TrainingWindowExerciseProgression {
  exerciseId: string | null;
  exerciseName: string;
  /** e1RM ước tính tốt nhất (kg) trong tuần đầu / tuần cuối có dữ liệu bên trong cửa sổ. */
  baselineE1rmKg: number;
  currentE1rmKg: number;
  /** % thay đổi từ tuần quan sát đầu đến cuối; null khi chỉ quan sát được một tuần. */
  changePct: number | null;
  /** Số tuần riêng biệt của cửa sổ có một set đủ điều kiện (không khởi động, có tạ). */
  weeksObserved: number;
  dataQuality: TrainingDataQuality;
}

export interface TrainingWindowEffortSeries {
  observedSets: number;
  totalCompletedSets: number;
  weeklyAvg: number[];
  trend: RpeTrend["trend"] | RirTrend["trend"] | null;
  dataQuality: TrainingDataQuality;
}

export interface TrainingWindowSignal {
  code: "TRAINING_ADHERENCE_GOOD" | "TRAINING_ADHERENCE_LOW" | "INSUFFICIENT_TRAINING_HISTORY";
  /** Dữ liệu cơ sở dạng thuần để nơi dùng hiển thị/kiểm chứng vì sao mà không phải tính lại. */
  basis: Record<string, number | string>;
}

export interface TrainingAnalyticsWindow {
  period: { from: string; to: string; days: number };
  adherence: TrainingWindowAdherence;
  frequency: TrainingWindowFrequency;
  volume: TrainingWindowVolume;
  progression: {
    /** Chỉ N bài được tập thường xuyên nhất (computeE1rmTrend topN). */
    exercises: TrainingWindowExerciseProgression[];
    dataQuality: TrainingDataQuality;
  };
  /** Logic plateau hiện có là một tổ hợp bên trong decision engine của cycle
     * (cần phạm vi cycle + InBody + cổng adherence); nó không phải một bộ phân loại cửa sổ
     * trượt độc lập, nên không được làm giả ở đây. */
  plateau: { status: "NOT_AVAILABLE"; reason: string };
  effort: {
    rpe: TrainingWindowEffortSeries;
    rir: TrainingWindowEffortSeries;
    sessionFeedback: {
      feedbackCount: number;
      averageSessionRpe: number | null;
      sessionRpeSource: "session_feedback" | "set_rpe_fallback" | "none";
      averagePainScore: number | null;
      /** 0..1 (trung bình readiness ÷ 10). null nếu không ai điền readiness. */
      recoveryScore: number | null;
      dataQuality: TrainingDataQuality;
    };
  };
  signals: TrainingWindowSignal[];
  dataQuality: TrainingDataQuality;
}

// ─── cửa sổ ─────────────────────────────────────────────────────────

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function normalizeWindowDays(days: number | undefined): number {
  if (days == null) return TRAINING_WINDOW_DEFAULT_DAYS;
  if (!Number.isInteger(days) || days < TRAINING_WINDOW_MIN_DAYS || days > TRAINING_WINDOW_MAX_DAYS) {
    throw new RangeError(
      `days must be an integer between ${TRAINING_WINDOW_MIN_DAYS} and ${TRAINING_WINDOW_MAX_DAYS}`,
    );
  }
  return days;
}

/** Cửa sổ = `days` ngày lịch UTC kết thúc ở (và gồm) ngày UTC của asOf, bắt đầu
 * 00:00:00Z (WorkoutSchedule.date được lưu chỉ-ngày ở UTC midnight), kết thúc tại
 * thời điểm asOf — nên các dòng có ngày sau asOf (buổi tương lai) bị loại, đúng quy ước
 * `date >= start AND date <= asOf` mà computeAdherence/fetchCompletedSets dùng. */
export function resolveTrainingWindow(asOf: Date, days: number): { from: Date; to: Date } {
  const from = new Date(startOfUtcDay(asOf).getTime() - (days - 1) * 86_400_000);
  return { from, to: asOf };
}

// ─── lắp ráp thuần (unit test được không cần DB) ─────────────────────────

export interface TrainingWindowSetRow {
  date: Date;
  weight: number | null;
  reps: number | null;
  rpe: number | null;
  rir: number | null;
  exerciseName: string;
  exerciseId?: string;
  setType: string | null;
}

export interface TrainingWindowInputs {
  from: Date;
  to: Date;
  days: number;
  adherence: AdherenceMetric;
  workout: {
    sets: TrainingWindowSetRow[];
    volumeByWeek: VolumeWeek[];
    volumeChangePct: number | null;
    e1rmTrend: Array<{ exerciseName: string; weeklyTop: Array<{ week: number; e1rm: number }> }>;
    rpeTrend: RpeTrend;
    rirTrend: RirTrend;
  };
  sessionFeedback: Array<{
    readinessScore: number | null;
    sessionRpe: number | null;
    painScore: number | null;
    date: string;
  }>;
  /** True khi có một workout trước `from` — phân biệt STALE với NO_DATA. */
  hasActivityBeforeWindow: boolean;
}

function meetsMinimumSample(days: number, observed: number): boolean {
  return (
    days >= cycleThresholds.assessment.minimumCycleDays &&
    observed >= cycleThresholds.assessment.minimumCompletedSessions
  );
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function effortSeries(
  sets: TrainingWindowSetRow[],
  key: "rpe" | "rir",
  trend: RpeTrend | RirTrend,
): TrainingWindowEffortSeries {
  const observed = sets.filter((s) => s[key] != null).length;
  const total = sets.length;
  let dataQuality: TrainingDataQuality;
  if (total === 0) dataQuality = "NO_DATA";
  else if (observed === 0) dataQuality = "NO_DATA"; // never logged — not "0 effort"
  else if (trend.weeklyAvg.length < 3) dataQuality = "INSUFFICIENT_HISTORY";
  else if (observed / total < 0.5) dataQuality = "PARTIAL";
  else dataQuality = "SUFFICIENT";
  return {
    observedSets: observed,
    totalCompletedSets: total,
    weeklyAvg: trend.weeklyAvg,
    // Các nhãn xu hướng sẵn có cần >=3 tuần; dưới đó "stable" là mặc định, không phải một kết luận.
    trend: trend.weeklyAvg.length >= 3 ? trend.trend : null,
    dataQuality,
  };
}

export function buildTrainingAnalyticsWindow(input: TrainingWindowInputs): TrainingAnalyticsWindow {
  const { days, adherence, workout } = input;
  const completedSets = workout.sets;
  const trainingDays = new Set(completedSets.map((s) => new Date(s.date).toISOString().slice(0, 10)));
  const trainingDaysLogged = trainingDays.size;
  const hasAnyActivity = adherence.total > 0 || completedSets.length > 0;

  // ── adherence
  const hasSchedule = adherence.total > 0;
  const adherenceBlock: TrainingWindowAdherence = {
    state: hasSchedule ? "MEASURED" : "NO_SCHEDULE",
    scheduledSessions: adherence.total,
    completedSessions: adherence.completed,
    missedSessions: hasSchedule ? adherence.total - adherence.completed : null,
    completionRate: adherence.percent == null ? null : Math.round(adherence.percent) / 100,
    dataQuality: !hasSchedule
      ? "NO_DATA"
      : meetsMinimumSample(days, adherence.total)
        ? "SUFFICIENT"
        : "PARTIAL",
  };

  // ── tần suất
  const weeks = days / 7;
  const sessionsObserved = Math.max(adherence.completed, trainingDaysLogged);
  const frequency: TrainingWindowFrequency = {
    completedPerWeek: hasAnyActivity ? round1(sessionsObserved / weeks) : null,
    scheduledPerWeek: hasSchedule ? round1(adherence.total / weeks) : null,
    trainingDaysLogged,
    weeklyVolumeConsistency: computePerformanceConsistencyScore(workout.volumeByWeek),
    dataQuality:
      sessionsObserved === 0
        ? "NO_DATA"
        : sessionsObserved < 2
          ? "INSUFFICIENT_HISTORY"
          : meetsMinimumSample(days, sessionsObserved)
            ? "SUFFICIENT"
            : "PARTIAL",
  };

  // ── volume
  const byMuscleGroupKg: Record<string, number> = {};
  let totalVolumeLoadKg = 0;
  for (const w of workout.volumeByWeek) {
    totalVolumeLoadKg += w.totalVolumeKg;
    for (const [group, v] of Object.entries(w.byMuscleGroup)) {
      byMuscleGroupKg[group] = (byMuscleGroupKg[group] ?? 0) + v;
    }
  }
  const loadedSetCount = completedSets.filter((s) => s.weight != null && s.reps != null).length;
  const volume: TrainingWindowVolume = {
    totalVolumeLoadKg: Math.round(totalVolumeLoadKg),
    byMuscleGroupKg: Object.fromEntries(
      Object.entries(byMuscleGroupKg).map(([k, v]) => [k, Math.round(v)]),
    ),
    byWeek: workout.volumeByWeek.map((w) => ({
      week: w.week,
      totalVolumeKg: Math.round(w.totalVolumeKg),
      byMuscleGroup: Object.fromEntries(
        Object.entries(w.byMuscleGroup).map(([k, v]) => [k, Math.round(v)]),
      ),
    })),
    volumeTrendPercent: workout.volumeChangePct,
    completedSetCount: completedSets.length,
    loadedSetCount,
    dataQuality:
      loadedSetCount === 0
        ? completedSets.length === 0
          ? "NO_DATA"
          : "PARTIAL" // sets exist but none carry load×reps (e.g. bodyweight-only)
        : trainingDaysLogged < 2
          ? "INSUFFICIENT_HISTORY"
          : meetsMinimumSample(days, trainingDaysLogged)
            ? "SUFFICIENT"
            : "PARTIAL",
  };

  // ── tiến triển
  const idByName = new Map<string, string>();
  for (const s of completedSets) {
    if (s.exerciseId && !idByName.has(s.exerciseName)) idByName.set(s.exerciseName, s.exerciseId);
  }
  const progressionRaw = computeExerciseProgression(workout.e1rmTrend);
  const weeksByName = new Map(workout.e1rmTrend.map((t) => [t.exerciseName, t.weeklyTop.length]));
  const exercises: TrainingWindowExerciseProgression[] = progressionRaw.map((p) => {
    const weeksObserved = weeksByName.get(p.exerciseName) ?? 0;
    return {
      exerciseId: idByName.get(p.exerciseName) ?? null,
      exerciseName: p.exerciseName,
      baselineE1rmKg: p.firstWeekE1rm,
      currentE1rmKg: p.lastWeekE1rm,
      changePct: p.changePct,
      weeksObserved,
      // plateauWindowWeeks (config sẵn có) là "số tuần lịch sử cần trước khi đánh giá
      // được một lần chững" của chính repository — dùng lại làm mức tối thiểu cho một
      // xu hướng nhiều hơn chênh lệch hai điểm.
      dataQuality:
        weeksObserved >= cycleThresholds.assessment.plateauWindowWeeks
          ? "SUFFICIENT"
          : weeksObserved === 2
            ? "PARTIAL"
            : "INSUFFICIENT_HISTORY",
    };
  });
  const progressionQuality: TrainingDataQuality =
    exercises.length === 0
      ? "NO_DATA"
      : exercises.some((e) => e.dataQuality === "SUFFICIENT")
        ? "SUFFICIENT"
        : exercises.some((e) => e.dataQuality === "PARTIAL")
          ? "PARTIAL"
          : "INSUFFICIENT_HISTORY";

  // ── tín hiệu nỗ lực / hồi phục
  const fatigue = computeFatigueRecoveryMetrics(input.sessionFeedback, workout.rpeTrend);
  const feedbackCount = input.sessionFeedback.length;
  const hasReadiness = input.sessionFeedback.some((f) => f.readinessScore != null);
  const hasPain = input.sessionFeedback.some((f) => f.painScore != null);
  const sessionFeedback = {
    feedbackCount,
    averageSessionRpe: fatigue.averageSessionRpe,
    sessionRpeSource: fatigue.sessionRpeSource,
    averagePainScore: fatigue.averagePainScore,
    recoveryScore: fatigue.recoveryScore,
    dataQuality: (feedbackCount === 0 || (!hasReadiness && !hasPain && fatigue.sessionRpeSource === "none")
      ? "NO_DATA"
      : feedbackCount < 3
        ? "INSUFFICIENT_HISTORY"
        : "PARTIAL") as TrainingDataQuality,
  };

  // ── chất lượng tổng thể
  let dataQuality: TrainingDataQuality;
  if (!hasAnyActivity) dataQuality = input.hasActivityBeforeWindow ? "STALE" : "NO_DATA";
  else if (sessionsObserved < 2) dataQuality = "INSUFFICIENT_HISTORY";
  else if (meetsMinimumSample(days, sessionsObserved)) dataQuality = "SUFFICIENT";
  else dataQuality = "PARTIAL";

  // ── tín hiệu: ngưỡng là của chính repository (cycleThresholds.classification)
  const signals: TrainingWindowSignal[] = [];
  if (adherenceBlock.state === "MEASURED" && adherenceBlock.dataQuality === "SUFFICIENT") {
    const pct = Math.round((adherenceBlock.completionRate ?? 0) * 100);
    if (pct >= cycleThresholds.classification.adherenceProgressingMinPct) {
      signals.push({
        code: "TRAINING_ADHERENCE_GOOD",
        basis: { completionPct: pct, thresholdPct: cycleThresholds.classification.adherenceProgressingMinPct },
      });
    } else if (pct <= cycleThresholds.classification.adherenceDecliningMaxPct) {
      signals.push({
        code: "TRAINING_ADHERENCE_LOW",
        basis: { completionPct: pct, thresholdPct: cycleThresholds.classification.adherenceDecliningMaxPct },
      });
    }
  }
  if (dataQuality === "INSUFFICIENT_HISTORY") {
    signals.push({
      code: "INSUFFICIENT_TRAINING_HISTORY",
      basis: { sessionsObserved, windowDays: days },
    });
  }

  return {
    period: { from: input.from.toISOString(), to: input.to.toISOString(), days },
    adherence: adherenceBlock,
    frequency,
    volume,
    progression: { exercises, dataQuality: progressionQuality },
    plateau: {
      status: "NOT_AVAILABLE",
      reason:
        "Plateau detection exists only as a composite inside the cycle decision engine (needs cycle scope, InBody and adherence gates); no standalone rolling-window classifier exists.",
    },
    effort: {
      rpe: effortSeries(completedSets, "rpe", workout.rpeTrend),
      rir: effortSeries(completedSets, "rir", workout.rirTrend),
      sessionFeedback,
    },
    signals,
    dataQuality,
  };
}

// ─── read path ───────────────────────────────────────────────────────────

export async function getTrainingAnalyticsWindow(
  userId: string,
  opts: { days?: number; asOf?: Date } = {},
): Promise<TrainingAnalyticsWindow> {
  const days = normalizeWindowDays(opts.days);
  const asOf = opts.asOf ?? new Date();
  const { from, to } = resolveTrainingWindow(asOf, days);

  // Truy vấn có giới hạn, theo người dùng — không có lượt gọi riêng theo từng workout / từng set.
  const [adherence, workout, feedbackRows] = await Promise.all([
    computeAdherence(userId, null, from, to),
    computeWorkoutMetrics(userId, from, to, null),
    prisma.cycleSessionFeedback.findMany({
      where: { workoutSchedule: { userId, date: { gte: from, lte: to } } },
      select: {
        readinessScore: true,
        sessionRpe: true,
        painScore: true,
        workoutSchedule: { select: { date: true } },
      },
    }),
  ]);

  let hasActivityBeforeWindow = false;
  if (adherence.total === 0 && workout.sets.length === 0) {
    const prior = await prisma.workout.findFirst({
      where: { userId, date: { lt: from } },
      select: { id: true },
    });
    hasActivityBeforeWindow = prior != null;
  }

  return buildTrainingAnalyticsWindow({
    from,
    to,
    days,
    adherence,
    workout,
    sessionFeedback: feedbackRows.map((r) => ({
      readinessScore: r.readinessScore,
      sessionRpe: r.sessionRpe,
      painScore: r.painScore,
      date: r.workoutSchedule.date.toISOString(),
    })),
    hasActivityBeforeWindow,
  });
}
