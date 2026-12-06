import { prisma } from "../repositories/prisma";
import { estimate1RM } from "../utils/estimated-1rm.util";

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

/** Adherence tính đến nay: số buổi hoàn thành so với số buổi kế hoạch trong [startDate, asOf]. */
export async function computeAdherence(
  userId: string,
  planId: string | null,
  startDate: Date,
  asOf: Date,
): Promise<AdherenceMetric> {
  const schedules = await prisma.workoutSchedule.findMany({
    where: {
      userId,
      ...(planId ? { sourcePlanId: planId } : {}),
      date: { gte: startDate, lte: asOf },
    },
    select: { status: true },
  });
  const total = schedules.length;
  const completed = schedules.filter((s) => s.status === "COMPLETED").length;
  return {
    completed,
    total,
    percent: total > 0 ? Math.round((completed / total) * 100) : null,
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
      date: { gte: start, lte: end },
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
    volumeChangePct: computeVolumeChangePct(volumeByWeek),
    e1rmTrend: computeE1rmTrend(sets, cycleStart),
    rpeTrend: computeRpeTrend(sets, cycleStart),
    rirTrend: computeRirTrend(sets, cycleStart),
  };
}
