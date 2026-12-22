import { prisma } from "../repositories/prisma";
import { estimate1RM } from "../utils/estimated-1rm.util";
import { todayAsScheduleDate } from "../utils/schedule-lock.util";

function weekIndexOf(date: Date, cycleStart: Date): number {
  const days = Math.floor((date.getTime() - cycleStart.getTime()) / 86_400_000);
  return Math.max(0, Math.floor(days / 7)); // 0-indexed week number within the cycle
}

export interface AdherenceMetric {
  completed: number;
  total: number;
  /** null khi không có buổi nào được lên lịch để đánh giá — một cycle 0/0 không
     * bao giờ được đọc là 0% (không có dữ liệu bị nhầm là thất bại hoàn toàn)
     * hay 100% (không có dữ liệu bị nhầm là tuân thủ hoàn hảo). */
  percent: number | null;
  /** Buổi đã hoàn thành NGOÀI kế hoạch của cycle (WorkoutSchedule không gắn trainingCycleId, vd lịch thêm tay)
     * trong cùng khoảng thời gian. Không bao giờ tính vào completed/total/percent. Chỉ có khi basis = "CYCLE_SCHEDULES". */
  extraSessions?: number;
  /** Nguồn đếm: "CYCLE_SCHEDULES" = chỉ các WorkoutSchedule gắn trainingCycleId của cycle (cùng định nghĩa với
     * trang Lộ trình "x/y buổi"); "DATE_WINDOW" = dữ liệu cũ chưa có schedule nào gắn cycle, hoặc cửa sổ phân tích
     * không thuộc một cycle — đếm theo khoảng ngày như trước đây. */
  basis?: "CYCLE_SCHEDULES" | "DATE_WINDOW";
}

/** Cận trên ngày "đến hạn": WorkoutSchedule.date là nhãn ngày UTC-midnight theo múi giờ app, nên từ 00:00 đến 07:00 giờ VN
 * nhãn của "hôm nay" còn lớn hơn instant hiện tại (UTC) — nếu dùng thẳng `lte: asOf` thì buổi vừa tập hôm nay bị loại khỏi
 * adherence và volume. Nâng cận lên nhãn của chính ngày asOf. */
export function scheduleDueUpperBound(asOf: Date): Date {
  const dayLabel = todayAsScheduleDate(asOf);
  return dayLabel.getTime() > asOf.getTime() ? dayLabel : asOf;
}

export interface VolumeWeek {
  week: number;
  totalVolumeKg: number;
  byMuscleGroup: Record<string, number>;
}

export interface E1rmTrendPoint {
  exerciseName: string;
  weeklyTop: Array<{ week: number; e1rm: number }>;
}

export interface RpeTrend {
  weeklyAvg: number[];
  trend: "stable" | "increasing" | "decreasing";
}

export interface RirTrend {
  weeklyAvg: number[];
  trend: "stable" | "increasing" | "decreasing";
}

/**
 * Adherence tính đến nay: số buổi hoàn thành so với số buổi kế hoạch đã đến hạn.
 *
 * Có `cycleId`: nguồn đếm DUY NHẤT là các WorkoutSchedule gắn `trainingCycleId = cycleId` (liên kết program↔cycle chính
 * thức; TrainingCycle.planId không được ghi) — cùng tập schedule với "Buổi tập x/y" của trang Lộ trình. Buổi thêm tay
 * không gắn cycle KHÔNG tính vào completed/total mà được báo riêng ở `extraSessions`. Cycle chưa có schedule nào gắn
 * (dữ liệu cũ) thì rơi về đếm theo khoảng ngày như trước (total = 0 vẫn cho percent = null, không chia 0).
 * Không có `cycleId` (cửa sổ phân tích theo người dùng): giữ hành vi đếm theo khoảng ngày.
 */
export async function computeAdherence(
  userId: string,
  planId: string | null,
  startDate: Date,
  asOf: Date,
  cycleId?: string | null,
): Promise<AdherenceMetric> {
  const upper = scheduleDueUpperBound(asOf);

  if (cycleId) {
    const linked = await prisma.workoutSchedule.findMany({
      where: { userId, trainingCycleId: cycleId },
      select: { status: true, date: true },
    });
    if (linked.length > 0) {
      const due = linked.filter((s) => s.date.getTime() <= upper.getTime());
      const completed = due.filter((s) => s.status === "COMPLETED").length;
      const extraSessions = await prisma.workoutSchedule.count({
        where: {
          userId,
          trainingCycleId: null,
          status: "COMPLETED",
          date: { gte: startDate, lte: upper },
        },
      });
      return {
        completed,
        total: due.length,
        percent: due.length > 0 ? Math.round((completed / due.length) * 100) : null,
        extraSessions,
        basis: "CYCLE_SCHEDULES",
      };
    }
  }

  const schedules = await prisma.workoutSchedule.findMany({
    where: {
      userId,
      ...(planId ? { sourcePlanId: planId } : {}),
      date: { gte: startDate, lte: upper },
    },
    select: { status: true },
  });
  const total = schedules.length;
  const completed = schedules.filter((s) => s.status === "COMPLETED").length;
  return {
    completed,
    total,
    percent: total > 0 ? Math.round((completed / total) * 100) : null,
    ...(cycleId ? { basis: "DATE_WINDOW" as const } : {}),
  };
}

interface SetRow {
  weight: number | null;
  reps: number | null;
  rpe: number | null;
  rir: number | null;
  completed: boolean;
  date: Date;
  exerciseName: string;
  /** Exercise.id chuẩn — tùy chọn để các fixture SetRow có sẵn vẫn hợp lệ. */
  exerciseId?: string;
  muscleGroups: string[];
  /** SET_TYPES từ fitness.models.ts (WARMUP/WORKING/TOP/BACKOFF/FAILURE),
     * null với các dòng có trước khi có log set nâng cao. Dùng để loại set khởi động
     * khỏi e1RM/PR/RPE/RIR (tín hiệu hiệu suất tối đa và nỗ lực mà một set khởi động,
     * theo định nghĩa, không đại diện — quy ước ngành theo docs/OPENGYM_RESEARCH_SOURCES.md,
     * không phải khẳng định khoa học) — cố ý KHÔNG loại khỏi volume (computeVolumeByWeek),
     * vì set khởi động vẫn là công việc thật đã thực hiện, đóng góp vào tải/mệt mỏi. */
  setType: string | null;
}

async function fetchCompletedSets(
  userId: string,
  start: Date,
  end: Date,
  sourcePlanId?: string | null,
): Promise<SetRow[]> {
  // Workout không có sourcePlanId trực tiếp — giới hạn qua WorkoutSchedule liên kết
  // khi có plan, để người dùng có nhiều hơn một plan/cycle chồng cùng khoảng ngày
  // (vd một cycle test cũ còn nằm trong cùng tháng) không bị các set của nó lọt vào
  // phép tính volume/e1RM/PR của một cycle KHÁC. Tùy chọn và an toàn với undefined:
  // bỏ qua thì tái hiện đúng hành vi cũ (không giới hạn) với mọi caller không có plan để giới hạn.
  const workouts = await prisma.workout.findMany({
    where: {
      userId,
      date: { gte: start, lte: scheduleDueUpperBound(end) },
      ...(sourcePlanId ? { schedules: { some: { sourcePlanId } } } : {}),
    },
    select: {
      date: true,
      exercises: {
        select: {
          exercise: { select: { id: true, exerciseName: true, muscleGroupsActivated: true } },
          workoutSets: {
            where: { completed: true },
            select: { weight: true, reps: true, rpe: true, rir: true, completed: true, setType: true },
          },
        },
      },
    },
  });

  const rows: SetRow[] = [];
  for (const w of workouts) {
    for (const ex of w.exercises) {
      for (const set of ex.workoutSets) {
        rows.push({
          weight: set.weight,
          reps: set.reps,
          rpe: set.rpe,
          rir: set.rir,
          completed: set.completed,
          date: w.date,
          exerciseName: ex.exercise.exerciseName,
          exerciseId: ex.exercise.id,
          muscleGroups: ex.exercise.muscleGroupsActivated ?? [],
          setType: set.setType,
        });
      }
    }
  }
  return rows;
}

/** Volume tập (Σ tạ×rep) theo từng tuần của cycle, chia theo nhóm cơ. */
export function computeVolumeByWeek(
  sets: SetRow[],
  cycleStart: Date,
): VolumeWeek[] {
  const weeks = new Map<number, VolumeWeek>();
  for (const s of sets) {
    if (s.weight == null || s.reps == null) continue;
    const week = weekIndexOf(s.date, cycleStart);
    const volume = s.weight * s.reps;
    if (!weeks.has(week)) {
      weeks.set(week, { week, totalVolumeKg: 0, byMuscleGroup: {} });
    }
    const entry = weeks.get(week)!;
    entry.totalVolumeKg += volume;
    for (const group of s.muscleGroups) {
      entry.byMuscleGroup[group] = (entry.byMuscleGroup[group] ?? 0) + volume;
    }
  }
  return [...weeks.values()].sort((a, b) => a.week - b.week);
}

/** Tổng reps theo tuần của các set KHÔNG có tạ ngoài (weight null hoặc 0 — bài tự trọng). Số đo riêng để biểu đồ có
 * cái để hiện khi volume kg×reps = 0; KHÔNG đổi công thức volume và không thay thế volumeByWeek. */
export function computeBodyweightRepsByWeek(
  sets: SetRow[],
  cycleStart: Date,
): Array<{ week: number; totalReps: number }> {
  const weeks = new Map<number, number>();
  for (const s of sets) {
    if (s.reps == null || s.reps <= 0 || (s.weight != null && s.weight > 0)) continue;
    const week = weekIndexOf(s.date, cycleStart);
    weeks.set(week, (weeks.get(week) ?? 0) + s.reps);
  }
  return [...weeks.entries()].sort(([a], [b]) => a - b).map(([week, totalReps]) => ({ week, totalReps }));
}

/** % thay đổi tổng volume: tuần cuối có dữ liệu so với tuần đầu của cycle. */
export function computeVolumeChangePct(weeks: VolumeWeek[]): number | null {
  if (weeks.length < 2) return null;
  const first = weeks[0].totalVolumeKg;
  const last = weeks[weeks.length - 1].totalVolumeKg;
  if (first <= 0) return null;
  return Math.round(((last - first) / first) * 1000) / 10;
}

/** Xu hướng e1RM của set đỉnh theo tuần cho các bài được tập thường xuyên nhất (theo kinh nghiệm là các bài chính của người dùng). */
export function computeE1rmTrend(
  sets: SetRow[],
  cycleStart: Date,
  topN = 5,
): E1rmTrendPoint[] {
  const byExercise = new Map<string, SetRow[]>();
  for (const s of sets) {
    if (s.weight == null || s.reps == null || s.setType === "WARMUP") continue;
    if (!byExercise.has(s.exerciseName)) byExercise.set(s.exerciseName, []);
    byExercise.get(s.exerciseName)!.push(s);
  }

  const ranked = [...byExercise.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, topN);

  return ranked.map(([exerciseName, exSets]) => {
    const byWeek = new Map<number, number>();
    for (const s of exSets) {
      const week = weekIndexOf(s.date, cycleStart);
      const e1rm = estimate1RM(s.weight!, s.reps!);
      byWeek.set(week, Math.max(byWeek.get(week) ?? 0, e1rm));
    }
    const weeklyTop = [...byWeek.entries()]
      .sort(([a], [b]) => a - b)
      .map(([week, e1rm]) => ({ week, e1rm: Math.round(e1rm * 10) / 10 }));
    return { exerciseName, weeklyTop };
  });
}

/** PR mới trong cycle: tạ tối đa của cycle cho mỗi bài vượt tạ tối đa mọi thời đại trước cycle. */
export async function computeNewPRs(
  userId: string,
  cycleSets: SetRow[],
  cycleStart: Date,
): Promise<string[]> {
  const exerciseNames = [...new Set(cycleSets.map((s) => s.exerciseName))];
  if (exerciseNames.length === 0) return [];

  const priorBest = await prisma.workoutSet.findMany({
    where: {
      completed: true,
      // `setType: { not: "WARMUP" }` của Prisma một mình sẽ loại luôn mọi dòng
      // setType NULL (logic ba trị chuẩn của SQL — đã kiểm chứng thực nghiệm trên DB dev
      // thật trước khi viết: với toàn bộ 485,741 dòng sẵn có ở setType=null, riêng bộ lọc
      // đó khớp KHÔNG dòng nào). Phần lớn dòng thật có trước UI log set nâng cao và là
      // null, nên OR này không phải trang điểm tùy chọn — thiếu nó, việc phát hiện PR sẽ
      // tắt âm thầm với gần như mọi người dùng.
      OR: [{ setType: null }, { setType: { not: "WARMUP" } }],
      workoutExercise: {
        exercise: { exerciseName: { in: exerciseNames } },
        workout: { userId, date: { lt: cycleStart } },
      },
    },
    select: {
      weight: true,
      workoutExercise: { select: { exercise: { select: { exerciseName: true } } } },
    },
  });

  const priorMax = new Map<string, number>();
  for (const s of priorBest) {
    if (s.weight == null) continue;
    const name = s.workoutExercise.exercise.exerciseName;
    priorMax.set(name, Math.max(priorMax.get(name) ?? 0, s.weight));
  }

  const cycleMax = new Map<string, number>();
  for (const s of cycleSets) {
    if (s.weight == null || s.setType === "WARMUP") continue;
    cycleMax.set(s.exerciseName, Math.max(cycleMax.get(s.exerciseName) ?? 0, s.weight));
  }

  const prs: string[] = [];
  for (const [name, max] of cycleMax) {
    const prior = priorMax.get(name);
    if (prior == null || max > prior) prs.push(name);
  }
  return prs;
}

/** Xu hướng RPE qua các tuần của cycle — dùng làm chỉ báo thay thế cho mệt mỏi. */
export function computeRpeTrend(sets: SetRow[], cycleStart: Date): RpeTrend {
  const byWeek = new Map<number, number[]>();
  for (const s of sets) {
    if (s.rpe == null) continue;
    const week = weekIndexOf(s.date, cycleStart);
    if (!byWeek.has(week)) byWeek.set(week, []);
    byWeek.get(week)!.push(s.rpe);
  }
  const weeklyAvg = [...byWeek.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, values]) => Math.round((values.reduce((s, v) => s + v, 0) / values.length) * 10) / 10);

  let trend: RpeTrend["trend"] = "stable";
  if (weeklyAvg.length >= 3) {
    const risingStreak = weeklyAvg
      .slice(-3)
      .every((v, i, arr) => i === 0 || v >= arr[i - 1]);
    const fallingStreak = weeklyAvg
      .slice(-3)
      .every((v, i, arr) => i === 0 || v <= arr[i - 1]);
    if (risingStreak && weeklyAvg[weeklyAvg.length - 1] > weeklyAvg[weeklyAvg.length - 3]) {
      trend = "increasing";
    } else if (fallingStreak && weeklyAvg[weeklyAvg.length - 1] < weeklyAvg[weeklyAvg.length - 3]) {
      trend = "decreasing";
    }
  }
  return { weeklyAvg, trend };
}

/** Xu hướng RIR (Reps in Reserve) qua các tuần của cycle — phản chiếu đúng hình dạng của
 * computeRpeTrend. Dựa trên WorkoutSet.rir, thêm trong migration
 * 20260728010000_workout_set_rir; trước migration đó schema này không có nguồn dữ liệu RIR
 * nào (xem doc của averageRir trong cycle-metrics.engine.ts về lịch sử đã giải quyết đó). */
export function computeRirTrend(sets: SetRow[], cycleStart: Date): RirTrend {
  const byWeek = new Map<number, number[]>();
  for (const s of sets) {
    if (s.rir == null) continue;
    const week = weekIndexOf(s.date, cycleStart);
    if (!byWeek.has(week)) byWeek.set(week, []);
    byWeek.get(week)!.push(s.rir);
  }
  const weeklyAvg = [...byWeek.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, values]) => Math.round((values.reduce((s, v) => s + v, 0) / values.length) * 10) / 10);

  let trend: RirTrend["trend"] = "stable";
  if (weeklyAvg.length >= 3) {
    const risingStreak = weeklyAvg
      .slice(-3)
      .every((v, i, arr) => i === 0 || v >= arr[i - 1]);
    const fallingStreak = weeklyAvg
      .slice(-3)
      .every((v, i, arr) => i === 0 || v <= arr[i - 1]);
    if (risingStreak && weeklyAvg[weeklyAvg.length - 1] > weeklyAvg[weeklyAvg.length - 3]) {
      trend = "increasing";
    } else if (fallingStreak && weeklyAvg[weeklyAvg.length - 1] < weeklyAvg[weeklyAvg.length - 3]) {
      trend = "decreasing";
    }
  }
  return { weeklyAvg, trend };
}

export async function computeWorkoutMetrics(
  userId: string,
  cycleStart: Date,
  asOf: Date,
  sourcePlanId?: string | null,
) {
  const sets = await fetchCompletedSets(userId, cycleStart, asOf, sourcePlanId);
  const volumeByWeek = computeVolumeByWeek(sets, cycleStart);
  return {
    sets,
    volumeByWeek,
    bodyweightRepsByWeek: computeBodyweightRepsByWeek(sets, cycleStart),
    volumeChangePct: computeVolumeChangePct(volumeByWeek),
    e1rmTrend: computeE1rmTrend(sets, cycleStart),
    rpeTrend: computeRpeTrend(sets, cycleStart),
    rirTrend: computeRirTrend(sets, cycleStart),
  };
}
