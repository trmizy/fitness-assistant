// Engine tính metrics của một TrainingCycle (adherence, volume, e1RM, thành phần cơ thể, mệt mỏi/hồi phục, chất lượng dữ liệu).
// Là đầu vào đo được của Decision Engine (cycle-decision.engine.ts); điểm 0-1 ở đây là tín hiệu mô tả, chưa phải quyết định.
import { prisma } from "../repositories/prisma";
import { cycleThresholds } from "../config/cycle-thresholds.config";
import type { InBodyEntrySnapshot } from "../clients/user.client";
import {
  computeAdherence,
  computeWorkoutMetrics,
  computeNewPRs,
  type AdherenceMetric,
  type VolumeWeek,
  type E1rmTrendPoint,
  type RpeTrend,
  type RirTrend,
} from "./training-cycle-metrics.service";
import { evaluateInBodyQuality, type InBodyQualityResult, type InBodyTrendPoint } from "./inbody-quality.evaluator";

export interface ExerciseProgression {
  exerciseName: string;
  firstWeekE1rm: number;
  lastWeekE1rm: number;
  changePct: number | null; // null if only one data point
  isPriority: boolean;
}

export interface FieldTrend {
  direction: "up" | "flat" | "down";
  changePerWeek: number | null;
  dataPoints: number;
}

export interface FatigueRecoveryMetrics {
  averageSessionRpe: number | null;
  sessionRpeSource: "session_feedback" | "set_rpe_fallback" | "none";
  rpeTrend: RpeTrend["trend"];
  painTrend: FieldTrend | null;
  averagePainScore: number | null;
  fatigueScore: number | null; // 0-1, higher = more fatigued (from RPE + pain trend)
  recoveryScore: number | null; // 0-1, higher = better recovery (from readinessScore trend)
}

export interface CycleMetricsResult {
  adherenceRate: number; // 0-1 (AdherenceMetric.percent / 100) — 0 when hasScheduledSessions is false; callers must check hasScheduledSessions before displaying this as a percentage
  completionRate: number; // alias of adherenceRate today — kept as a distinct field per spec, may diverge later (e.g. counting partial completions)
  /** false khi cửa sổ hoàn toàn không có buổi tập nào được lên lịch —
     * phân biệt "adherence 0% thật" với "chưa có dữ liệu để đánh giá". Frontend
     * phải hiển thị "Chưa có dữ liệu"/tương tự thay vì "0%" khi giá trị này là
     * false (xem CycleProgressSection trong TrainingCyclePage.tsx). */
  hasScheduledSessions: boolean;
  workoutsPerWeek: number;
  weeklyVolumeByMuscleGroup: VolumeWeek[];
  /** Tổng reps theo tuần của set không có tạ ngoài (tự trọng) — để UI hiện khi volume kg×reps = 0. */
  weeklyBodyweightReps?: Array<{ week: number; totalReps: number }>;
  volumeTrendPercent: number | null;
  /** % thay đổi volume mỗi tuần, từ hồi quy bình phương tối thiểu trên MỌI tuần
     * có dữ liệu (không chỉ đầu-so-cuối như volumeTrendPercent) — một tuần đầu/cuối
     * bất thường không thể chi phối tín hiệu này. Null khi có dưới 2 tuần dữ liệu volume. */
  volumeProgressionSlope: number | null;
  exerciseProgression: ExerciseProgression[];
  estimated1RmTrend: E1rmTrendPoint[];
  strengthProgressScore: number | null; // 0-1
  performanceConsistencyScore: number | null; // 0-1
  averageSessionRpe: number | null;
  rpeTrend: RpeTrend["trend"];
  averageRir: number | null;
  rirTrend: RirTrend["trend"];
  painTrend: FieldTrend | null;
  averagePainScore: number | null;
  fatigueScore: number | null;
  recoveryScore: number | null;
  bodyWeightTrend: FieldTrend | null;
  skeletalMuscleTrend: FieldTrend | null;
  bodyFatTrend: FieldTrend | null;
  goalProgressScore: number | null; // 0-1
  dataCompletenessScore: number; // 0-1
  dataQualityScore: number; // 0-1, folds in InBody quality confidence
  newPRs: string[];
  inBodyQuality: InBodyQualityResult;
  /** Số tuyệt đối buổi đã lên lịch nhưng chưa hoàn thành trong cửa sổ
     * (adherence.total - adherence.completed) — trước đây Decision Engine chỉ thấy
     * một tỉ lệ (adherenceRate), không phân biệt được "80% của 10 buổi" với "80%
     * của 100 buổi". Null mang cùng nghĩa 0/0 như AdherenceMetric.percent (xem doc
     * của computeAdherence) — 0 buổi lên lịch là "không có dữ liệu", không phải "0 buổi bỏ lỡ". */
  missedSessionCount: number | null;
  /** 0-1, hoặc null nếu cả cửa sổ không có log dinh dưỡng nào — không bao giờ
     * bịa thành 0. Kết hợp (số ngày có log ÷ số ngày của cửa sổ) với mức gần của calo
     * trung bình đã log so với NutritionGoal.calories. */
  nutritionConsistencyScore: number | null;
}

/** Thay đổi e1RM ước tính tuần đầu so với tuần cuối của từng bài tập, từ xu
 * hướng e1RM đỉnh theo tuần của từng bài sẵn có. Các bài ưu tiên/chính (từ
 * TrainingCycle.configuration.priorityExercises, so khớp không phân biệt hoa
 * thường) được gắn cờ để caller có thể đặt trọng số thay vì lấy trung bình mọi bài
 * như nhau — một bài phụ cô lập không nên tính ngang một PR squat. */
export function computeExerciseProgression(
  e1rmTrend: E1rmTrendPoint[],
  priorityExercises: string[] = [],
): ExerciseProgression[] {
  const prioritySet = new Set(priorityExercises.map((p) => p.toLowerCase()));
  return e1rmTrend
    .filter((ex) => ex.weeklyTop.length > 0)
    .map((ex) => {
      const first = ex.weeklyTop[0].e1rm;
      const last = ex.weeklyTop[ex.weeklyTop.length - 1].e1rm;
      const changePct =
        ex.weeklyTop.length >= 2 && first > 0 ? Math.round(((last - first) / first) * 1000) / 10 : null;
      return {
        exerciseName: ex.exerciseName,
        firstWeekE1rm: first,
        lastWeekE1rm: last,
        changePct,
        isPriority: prioritySet.has(ex.exerciseName.toLowerCase()),
      };
    });
}

/** Trung bình có trọng số của tiến triển e1RM các bài tập, trong 0-1 (0 = -20%
 * trở xuống ở mọi bài, 1 = +20% trở lên; kẹp/co giãn tuyến tính ở giữa). Bài ưu
 * tiên (nếu có cấu hình) nhân đôi trọng số — nếu không thì mọi bài đủ dữ liệu tính
 * như nhau, cố ý không chỉ lấy top-1. */
export function computeStrengthProgressScore(progression: ExerciseProgression[]): number | null {
  const withData = progression.filter((p) => p.changePct != null);
  if (withData.length === 0) return null;

  let weightedSum = 0;
  let totalWeight = 0;
  for (const p of withData) {
    const weight = p.isPriority ? 2 : 1;
    // Thang: -20% -> 0, 0% -> 0.5, +20% -> 1, có kẹp.
    const scaled = Math.max(0, Math.min(1, 0.5 + p.changePct! / 40));
    weightedSum += scaled * weight;
    totalWeight += weight;
  }
  return Math.round((weightedSum / totalWeight) * 100) / 100;
}

/** Điểm nhất quán dựa trên hệ số biến thiên (CV) của volume tập theo tuần:
 * phương sai tương đối thấp (đầu ra đều mỗi tuần) cho điểm gần 1, phương sai cao
 * (tuần tăng vọt/tuần sụp) gần 0. Không phán xét kiểu nào là "đúng" — chỉ là tín
 * hiệu mô tả đưa vào Decision Engine. */
export function computePerformanceConsistencyScore(volumeByWeek: VolumeWeek[]): number | null {
  const values = volumeByWeek.map((w) => w.totalVolumeKg).filter((v) => v > 0);
  if (values.length < 2) return null;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  if (mean === 0) return null;
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
  const cv = Math.sqrt(variance) / mean;
  // cv=0 -> điểm 1, cv>=1 -> điểm 0, tuyến tính ở giữa.
  return Math.round(Math.max(0, Math.min(1, 1 - cv)) * 100) / 100;
}

/** Phiên bản liên tục 0-1 của tín hiệu lên/phẳng/xuống classifyBodyComposition
 * sẵn có — thay đổi thành phần cơ thể đã tiến về phía (1) hay xa khỏi (0) mục tiêu
 * đã nêu, lấy 0.5 làm tâm cho "không thay đổi đáng kể". */
export function computeGoalProgressScore(
  goal: string | null,
  deltaSMM: number | null,
  deltaPBF: number | null,
  // Vận động viên mục tiêu hiệu suất (powerlifting/môn sức mạnh, không phải thể
  // hình) có thể phẳng/âm về thành phần cơ thể trong một cycle thành công — sức
  // mạnh/kỹ năng LÀ tiến bộ, không phải thay đổi cơ/mỡ. Trước đây hàm này trả null vô
  // điều kiện với ATHLETIC_PERFORMANCE, nghĩa là Decision Engine hoàn toàn không có
  // tín hiệu goalProgressScore cho mục tiêu này (xem
  // docs/USER_LEVEL_PERSONALIZATION_PLAN.md, nhóm D). Tùy chọn và tương thích ngược:
  // bỏ qua thì tái hiện đúng hành vi cũ với MUSCLE_GAIN/WEIGHT_LOSS/mục tiêu khác.
  strengthProgressScore?: number | null,
): number | null {
  const c = cycleThresholds.classification;
  if (goal === "MUSCLE_GAIN") {
    if (deltaSMM == null) return null;
    return Math.round(Math.max(0, Math.min(1, 0.5 + deltaSMM / (2 * c.smmProgressingMinKg))) * 100) / 100;
  }
  if (goal === "WEIGHT_LOSS") {
    if (deltaPBF == null) return null;
    return Math.round(Math.max(0, Math.min(1, 0.5 - deltaPBF / (2 * Math.abs(c.pbfProgressingMaxPct)))) * 100) / 100;
  }
  if (goal === "RECOMPOSITION") {
    // Trung bình của hai tín hiệu đang có (cơ tăng, mỡ giảm); thiếu một số đo thì dùng số còn lại.
    const scores = [
      computeGoalProgressScore("MUSCLE_GAIN", deltaSMM, deltaPBF),
      computeGoalProgressScore("WEIGHT_LOSS", deltaSMM, deltaPBF),
    ].filter((v): v is number => v != null);
    if (scores.length === 0) return null;
    return Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 100) / 100;
  }
  if (goal === "ATHLETIC_PERFORMANCE") {
    // computeStrengthProgressScore đã ở thang 0-1 (0.5 = không đổi), cùng thang mà
    // hàm này trả ở mọi nhánh khác — dùng lại trực tiếp thay vì suy ra một công
    // thức song song.
    return strengthProgressScore ?? null;
  }
  return null; // MAINTENANCE/unset — no single composition-based goal signal
}

function linearTrend(points: Array<{ dayOffset: number; value: number }>): FieldTrend | null {
  if (points.length === 0) return null;
  if (points.length === 1) return { direction: "flat", changePerWeek: null, dataPoints: 1 };

  // Độ dốc bình phương tối thiểu đơn giản (giá trị mỗi ngày), rồi quy ra mỗi tuần.
  const n = points.length;
  const sumX = points.reduce((s, p) => s + p.dayOffset, 0);
  const sumY = points.reduce((s, p) => s + p.value, 0);
  const sumXY = points.reduce((s, p) => s + p.dayOffset * p.value, 0);
  const sumXX = points.reduce((s, p) => s + p.dayOffset * p.dayOffset, 0);
  const denom = n * sumXX - sumX * sumX;
  const slopePerDay = denom !== 0 ? (n * sumXY - sumX * sumY) / denom : 0;
  const changePerWeek = Math.round(slopePerDay * 7 * 100) / 100;

  const direction: FieldTrend["direction"] =
    Math.abs(changePerWeek) < 0.05 ? "flat" : changePerWeek > 0 ? "up" : "down";
  return { direction, changePerWeek, dataPoints: n };
}

/** Xu hướng cân nặng/khối cơ xương/% mỡ từ mọi điểm InBody so sánh được (không
 * ngoại lai) của cycle — dùng đường xu hướng thật khi có từ 3 điểm trở lên, rơi
 * về delta 2 điểm, và trả null (không đoán) nếu ít hơn. Luôn làm việc trên
 * comparablePoints của InBodyDataQualityEvaluator, không bao giờ trên bản ghi thô
 * có lẫn ngoại lai. */
export function computeBodyCompositionTrends(comparablePoints: InBodyTrendPoint[]): {
  bodyWeightTrend: FieldTrend | null;
  skeletalMuscleTrend: FieldTrend | null;
  bodyFatTrend: FieldTrend | null;
} {
  if (comparablePoints.length === 0) {
    return { bodyWeightTrend: null, skeletalMuscleTrend: null, bodyFatTrend: null };
  }
  const t0 = new Date(comparablePoints[0].date).getTime();
  const dayOffset = (d: string) => (new Date(d).getTime() - t0) / 86_400_000;

  return {
    bodyWeightTrend: linearTrend(comparablePoints.map((p) => ({ dayOffset: dayOffset(p.date), value: p.weight }))),
    skeletalMuscleTrend: linearTrend(
      comparablePoints.map((p) => ({ dayOffset: dayOffset(p.date), value: p.muscleMass })),
    ),
    bodyFatTrend: linearTrend(
      comparablePoints
        .filter((p) => p.bodyFatPct != null)
        .map((p) => ({ dayOffset: dayOffset(p.date), value: p.bodyFatPct! })),
    ),
  };
}

/** % thay đổi volume theo tuần mỗi tuần, từ hồi quy bình phương tối thiểu trên
 * mọi tuần có dữ liệu — khác volumeChangePct (training-cycle-metrics.service.ts)
 * chỉ so tuần đầu và tuần cuối, một tuần nhiễu không thể chi phối tín hiệu này.
 * Null khi có dưới 2 tuần dữ liệu hoặc mốc gốc bằng 0/âm (không biểu diễn được % thay
 * đổi so với nó). */
export function computeVolumeProgressionSlope(weeks: VolumeWeek[]): number | null {
  if (weeks.length < 2) return null;
  const trend = linearTrend(weeks.map((w) => ({ dayOffset: w.week * 7, value: w.totalVolumeKg })));
  if (!trend || trend.changePerWeek == null) return null;
  const baseline = weeks[0].totalVolumeKg;
  if (baseline <= 0) return null;
  return Math.round((trend.changePerWeek / baseline) * 1000) / 10;
}

/** Điểm nhất quán dinh dưỡng 0-1: (số ngày có log bất kỳ bữa nào ÷ số ngày của
 * cửa sổ) kết hợp với mức gần của calo trung bình đã log so với NutritionGoal.calories.
 * Trả null (không bao giờ 0) khi cả cửa sổ không log gì — không có dữ liệu dinh
 * dưỡng là "chưa biết", không phải "nhất quán bằng 0". Giữ là một lần đọc DB async
 * thường (không gộp vào Promise.all của computeCycleMetrics) để caller không cần nó
 * (vd /complete cũ, hiện không đụng dinh dưỡng) không phải trả chi phí truy vấn. */
export async function computeNutritionConsistencyScore(params: {
  userId: string;
  startDate: Date;
  asOf: Date;
}): Promise<number | null> {
  const [mealCompletions, nutritionGoal] = await Promise.all([
    prisma.nutritionMealCompletion.findMany({
      where: { userId: params.userId, logDate: { gte: params.startDate, lte: params.asOf } },
      select: { logDate: true, status: true, consumedCalories: true },
    }),
    prisma.nutritionGoal.findFirst({ where: { userId: params.userId, status: "ACTIVE" } }),
  ]);
  if (mealCompletions.length === 0) return null;

  const byDay = new Map<string, { calories: number }>();
  for (const m of mealCompletions) {
    if (m.status !== "COMPLETED" && m.status !== "PARTIAL") continue;
    const key = m.logDate.toISOString().slice(0, 10);
    const day = byDay.get(key) ?? { calories: 0 };
    day.calories += m.consumedCalories ?? 0;
    byDay.set(key, day);
  }
  const loggedDays = [...byDay.values()];
  if (loggedDays.length === 0) return null;

  const totalDaysInWindow = Math.max(
    1,
    Math.floor((params.asOf.getTime() - params.startDate.getTime()) / 86_400_000) + 1,
  );
  const daysLoggedRatio = Math.min(1, loggedDays.length / totalDaysInWindow);
  const avgCalories = loggedDays.reduce((s, d) => s + d.calories, 0) / loggedDays.length;
  const targetCalories = nutritionGoal?.calories ?? null;
  // Chưa đặt mục tiêu nào — không đánh giá được độ gần, và không phạt vì điều đó.
  const closeness =
    targetCalories && targetCalories > 0
      ? Math.max(0, 1 - Math.abs(avgCalories - targetCalories) / targetCalories)
      : 1;

  return Math.round(daysLoggedRatio * closeness * 100) / 100;
}

interface SessionFeedbackRow {
  readinessScore: number | null;
  sessionRpe: number | null;
  painScore: number | null;
  date: string; // WorkoutSchedule.date, joined in
}

/** Metrics mệt mỏi/hồi phục/đau từ feedback chủ quan của từng buổi
 * (CycleSessionFeedback — nguồn dữ liệu mới tinh nên các cycle đầu thường chưa có;
 * rơi về xu hướng RPE mức set sẵn có khi chưa có feedback buổi, thay vì trả về
 * rỗng). */
export function computeFatigueRecoveryMetrics(
  sessionFeedback: SessionFeedbackRow[],
  fallbackRpeTrend: RpeTrend,
): FatigueRecoveryMetrics {
  const rpeValues = sessionFeedback.map((s) => s.sessionRpe).filter((v): v is number => v != null);
  const painValues = sessionFeedback
    .filter((s) => s.painScore != null)
    .map((s) => ({ dayOffset: 0, value: s.painScore as number, date: s.date }));
  const readinessValues = sessionFeedback.map((s) => s.readinessScore).filter((v): v is number => v != null);

  const hasSessionRpe = rpeValues.length > 0;
  const averageSessionRpe = hasSessionRpe
    ? Math.round((rpeValues.reduce((s, v) => s + v, 0) / rpeValues.length) * 10) / 10
    : fallbackRpeTrend.weeklyAvg.length > 0
      ? Math.round(
          (fallbackRpeTrend.weeklyAvg.reduce((s, v) => s + v, 0) / fallbackRpeTrend.weeklyAvg.length) * 10,
        ) / 10
      : null;

  let painTrend: FieldTrend | null = null;
  if (painValues.length > 0) {
    const t0 = new Date(painValues[0].date).getTime();
    painTrend = linearTrend(
      painValues.map((p) => ({ dayOffset: (new Date(p.date).getTime() - t0) / 86_400_000, value: p.value })),
    );
  }
  const averagePainScore =
    painValues.length > 0
      ? Math.round((painValues.reduce((s, v) => s + v.value, 0) / painValues.length) * 10) / 10
      : null;

  // fatigueScore: xu hướng RPE tăng + xu hướng đau tăng => mệt mỏi hơn (0-1).
  let fatigueScore: number | null = null;
  if (hasSessionRpe || fallbackRpeTrend.weeklyAvg.length > 0) {
    const rpeComponent =
      fallbackRpeTrend.trend === "increasing" ? 0.7 : fallbackRpeTrend.trend === "decreasing" ? 0.3 : 0.5;
    const painComponent = painTrend?.direction === "up" ? 0.8 : painTrend?.direction === "down" ? 0.2 : 0.5;
    fatigueScore = Math.round(((rpeComponent + painComponent) / 2) * 100) / 100;
  }

  const recoveryScore =
    readinessValues.length > 0
      ? Math.round((readinessValues.reduce((s, v) => s + v, 0) / readinessValues.length / 10) * 100) / 100
      : null;

  return {
    averageSessionRpe,
    sessionRpeSource: hasSessionRpe ? "session_feedback" : fallbackRpeTrend.weeklyAvg.length > 0 ? "set_rpe_fallback" : "none",
    rpeTrend: fallbackRpeTrend.trend,
    painTrend,
    averagePainScore,
    fatigueScore,
    recoveryScore,
  };
}

/** Tỉ lệ dữ liệu kỳ vọng thực sự có mặt, qua log tập, đo InBody và feedback
 * buổi tập — cấp cho dataQualityScore cùng confidenceMultiplier của
 * InBodyDataQualityEvaluator. */
export function computeDataCompletenessScore(params: {
  adherence: AdherenceMetric;
  inBodyRecordCount: number;
  minimumComparableInBodyRecords: number;
  sessionFeedbackCount: number;
  completedSessionCount: number;
}): number {
  const workoutLoggingCompleteness = params.adherence.total > 0 ? (params.adherence.percent ?? 0) / 100 : 0;
  const inbodyCompleteness = Math.min(
    1,
    params.inBodyRecordCount / Math.max(1, params.minimumComparableInBodyRecords),
  );
  const feedbackCompleteness =
    params.completedSessionCount > 0
      ? Math.min(1, params.sessionFeedbackCount / params.completedSessionCount)
      : 0;
  // Log tập quan trọng nhất (tín hiệu cốt lõi), InBody thứ hai, feedback chủ quan
  // sau cùng (tùy chọn nhất theo spec).
  const score = workoutLoggingCompleteness * 0.5 + inbodyCompleteness * 0.35 + feedbackCompleteness * 0.15;
  return Math.round(score * 100) / 100;
}

export async function computeCycleMetrics(params: {
  cycleId: string;
  userId: string;
  planId: string | null;
  goal: string | null;
  startDate: Date;
  asOf: Date;
  inBodyEntries: InBodyEntrySnapshot[]; // from CycleInBodyLink + start/end, caller-fetched
  priorityExercises?: string[]; // from TrainingCycle.configuration.priorityExercises
}): Promise<CycleMetricsResult> {
  const [adherence, workoutMetrics, sessionFeedbackRows, nutritionConsistencyScore] = await Promise.all([
    computeAdherence(params.userId, params.planId, params.startDate, params.asOf, params.cycleId),
    computeWorkoutMetrics(params.userId, params.startDate, params.asOf, params.planId),
    prisma.cycleSessionFeedback.findMany({
      where: { cycleId: params.cycleId },
      select: {
        readinessScore: true,
        sessionRpe: true,
        painScore: true,
        workoutSchedule: { select: { date: true } },
      },
    }),
    computeNutritionConsistencyScore({ userId: params.userId, startDate: params.startDate, asOf: params.asOf }),
  ]);

  const newPRs = await computeNewPRs(params.userId, workoutMetrics.sets, params.startDate);

  const sessionFeedback: SessionFeedbackRow[] = sessionFeedbackRows.map((r) => ({
    readinessScore: r.readinessScore,
    sessionRpe: r.sessionRpe,
    painScore: r.painScore,
    date: r.workoutSchedule.date.toISOString(),
  }));

  const inBodyQuality = evaluateInBodyQuality(params.inBodyEntries);
  const { bodyWeightTrend, skeletalMuscleTrend, bodyFatTrend } = computeBodyCompositionTrends(
    inBodyQuality.comparablePoints,
  );

  const deltaSMM =
    bodyWeightTrend && skeletalMuscleTrend && inBodyQuality.comparablePoints.length >= 2
      ? Math.round(
          (inBodyQuality.comparablePoints[inBodyQuality.comparablePoints.length - 1].muscleMass -
            inBodyQuality.comparablePoints[0].muscleMass) *
            100,
        ) / 100
      : null;
  const firstPct = inBodyQuality.comparablePoints[0]?.bodyFatPct;
  const lastPct = inBodyQuality.comparablePoints[inBodyQuality.comparablePoints.length - 1]?.bodyFatPct;
  const deltaPBF =
    inBodyQuality.comparablePoints.length >= 2 && firstPct != null && lastPct != null
      ? Math.round((lastPct - firstPct) * 100) / 100
      : null;

  const exerciseProgression = computeExerciseProgression(workoutMetrics.e1rmTrend, params.priorityExercises);
  const fatigueRecovery = computeFatigueRecoveryMetrics(sessionFeedback, workoutMetrics.rpeTrend);

  const cycleWeeks = Math.max(1, Math.ceil((params.asOf.getTime() - params.startDate.getTime()) / (7 * 86_400_000)));
  const dataCompletenessScore = computeDataCompletenessScore({
    adherence,
    inBodyRecordCount: inBodyQuality.comparableRecordCount,
    minimumComparableInBodyRecords: cycleThresholds.assessment.minimumComparableInBodyRecords,
    sessionFeedbackCount: sessionFeedback.length,
    completedSessionCount: adherence.completed,
  });
  const dataQualityScore =
    Math.round(dataCompletenessScore * inBodyQuality.confidenceMultiplier * 100) / 100;

  // adherence.percent là null khi không có buổi nào được lên lịch — ở đây coi là
  // 0 (không bỏ qua) để các cổng TOO_FEW_COMPLETED_SESSIONS / CYCLE_TOO_SHORT của chính
  // Decision Engine (nhìn thẳng completedSessions/cycleDurationDays, không nhìn
  // adherenceRate) mới là thứ đưa đúng một cycle 0/0 về INSUFFICIENT_DATA — field này chỉ
  // đơn giản là không để thành NaN.
  const adherenceRateValue = adherence.percent == null ? 0 : Math.round((adherence.percent / 100) * 100) / 100;
  const strengthProgressScoreValue = computeStrengthProgressScore(exerciseProgression);

  return {
    adherenceRate: adherenceRateValue,
    completionRate: adherenceRateValue,
    hasScheduledSessions: adherence.total > 0,
    workoutsPerWeek: Math.round((adherence.completed / cycleWeeks) * 10) / 10,
    weeklyVolumeByMuscleGroup: workoutMetrics.volumeByWeek,
    weeklyBodyweightReps: workoutMetrics.bodyweightRepsByWeek,
    volumeTrendPercent: workoutMetrics.volumeChangePct,
    volumeProgressionSlope: computeVolumeProgressionSlope(workoutMetrics.volumeByWeek),
    exerciseProgression,
    estimated1RmTrend: workoutMetrics.e1rmTrend,
    strengthProgressScore: strengthProgressScoreValue,
    performanceConsistencyScore: computePerformanceConsistencyScore(workoutMetrics.volumeByWeek),
    averageSessionRpe: fatigueRecovery.averageSessionRpe,
    rpeTrend: fatigueRecovery.rpeTrend,
    // Không có nguồn RIR ở tầng CycleSessionFeedback (mức buổi), chỉ có
    // WorkoutSet.rir mức set — lấy trung bình trên các tuần có log, cùng dạng với
    // phương án dự phòng mức set của averageSessionRpe.
    averageRir:
      workoutMetrics.rirTrend.weeklyAvg.length > 0
        ? Math.round(
            (workoutMetrics.rirTrend.weeklyAvg.reduce((s, v) => s + v, 0) /
              workoutMetrics.rirTrend.weeklyAvg.length) *
              10,
          ) / 10
        : null,
    rirTrend: workoutMetrics.rirTrend.trend,
    painTrend: fatigueRecovery.painTrend,
    averagePainScore: fatigueRecovery.averagePainScore,
    fatigueScore: fatigueRecovery.fatigueScore,
    recoveryScore: fatigueRecovery.recoveryScore,
    bodyWeightTrend,
    skeletalMuscleTrend,
    bodyFatTrend,
    goalProgressScore: computeGoalProgressScore(params.goal, deltaSMM, deltaPBF, strengthProgressScoreValue),
    dataCompletenessScore,
    dataQualityScore,
    newPRs,
    inBodyQuality,
    missedSessionCount: adherence.total > 0 ? adherence.total - adherence.completed : null,
    nutritionConsistencyScore,
  };
}
