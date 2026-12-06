// Service thống kê tập luyện: tổng quan, streak, heatmap cơ/hoạt động, biểu đồ tiến bộ theo bài. Chỉ đọc; "buổi hoàn thành" luôn tính theo
// WorkoutSchedule.status === "COMPLETED" (cùng định nghĩa với adherence của training cycle), còn volume lấy từ các dòng WorkoutSet thật.
import { workoutRepository } from "../repositories/workout.repository";
import { nutritionRepository } from "../repositories/nutrition.repository";
import { prisma } from "../repositories/prisma";
import {
  currentWeekRange,
  todayAsScheduleDate,
  scheduledDateLabel,
} from "../utils/schedule-lock.util";
import { computeMuscleScores, normalizeToIntensity, type MuscleLink } from "../utils/muscle-heatmap.util";
import { classifyDayState, type ActivityDayState } from "../utils/activity-heatmap.util";
import { computeSessionProgressPoint, type CompletedSetInput } from "../utils/exercise-progress.util";
import { trainingCycleService } from "./training-cycle.service";
import { workoutService } from "./workout.service";

const STREAK_LOOKBACK_DAYS = 400;

/** Chuỗi YYYY-MM-DD nghiêm ngặt -> Date UTC-midnight, hoặc null nếu không đúng
 * dạng đó. Cố ý không bao giờ giao cho `new Date(str)` với chuỗi chỉ-ngày — xem doc
 * module của muscle-heatmap về lý do. */
function parseDateOnlyUtc(value: string | undefined): Date | null {
  if (!value) return null;
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const [, y, m, d] = match;
  return new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
}

// Các ngày lịch liên tiếp (theo Asia/Ho_Chi_Minh), kết thúc ở hôm nay hoặc hôm
// qua, có ít nhất một WorkoutSchedule COMPLETED. Chính hôm nay chưa cần hoàn thành thì
// streak vẫn được tính (người dùng giữa ngày, chưa tập hôm nay, không nên thấy streak
// thật bị đặt về 0) — nhưng mọi ngày hổng thật đều làm đứt chuỗi. Thay cho placeholder
// "0 ngày" hard-code trước đây vốn không bao giờ được tính từ dữ liệu thật.
async function computeCurrentStreakDays(
  userId: string,
  now: Date,
): Promise<number> {
  const since = new Date(now.getTime() - STREAK_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const rows = await workoutRepository.findCompletedScheduleDates(userId, since);
  const completedLabels = new Set(
    (rows as { date: Date }[]).map((r) => scheduledDateLabel(r.date)),
  );

  const cursor = todayAsScheduleDate(now);
  if (!completedLabels.has(scheduledDateLabel(cursor))) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }

  let streak = 0;
  while (completedLabels.has(scheduledDateLabel(cursor))) {
    streak += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return streak;
}

export const statsService = {
  async getWorkoutStats(userId: string, days = 30) {
    const now = new Date();
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    // các tổng thời lượng/số bài tập vẫn lấy từ các dòng Workout thô — chúng không
    // thuộc số "buổi hoàn thành" vốn phải khớp định nghĩa của báo cáo cycle, và không có
    // gì khác suy ra con số mâu thuẫn từ chúng.
    const workouts = await workoutRepository.findForStats(userId, startDate);
    type WorkoutStat = {
      duration?: number | null;
      exercises: { length: number } | unknown[];
    };
    const typedWorkouts = workouts as WorkoutStat[];
    const totalDuration = typedWorkouts.reduce(
      (sum, w) => sum + (w.duration || 0),
      0,
    );
    const totalExercises = typedWorkouts.reduce(
      (sum, w) => sum + (w.exercises as unknown[]).length,
      0,
    );

    // "Buổi hoàn thành" dùng cùng định nghĩa chuẩn với code training-cycle/adherence
    // (WorkoutSchedule.status === "COMPLETED"), không phải số dòng Workout thô — xem doc
    // của countCompletedSchedules.
    const totalWorkouts = await workoutRepository.countCompletedSchedules(
      userId,
      startDate,
      now,
    );

    // weeklyWorkouts là field mà ô "Tuần này" của frontend đọc; trước đây nó là
    // undefined (luôn hiển thị 0/N hard-code) vì backend không có field nào cho nó.
    const { start: weekStart, end: weekEnd } = currentWeekRange(now);
    const weeklyWorkouts = await workoutRepository.countCompletedSchedules(
      userId,
      weekStart,
      weekEnd,
    );

    const currentStreakDays = await computeCurrentStreakDays(userId, now);

    return {
      totalWorkouts,
      weeklyWorkouts,
      currentStreakDays,
      totalDuration,
      totalExercises,
      averageDuration:
        totalWorkouts > 0 ? Math.round(totalDuration / totalWorkouts) : 0,
      workoutsPerWeek: (totalWorkouts / (days / 7)).toFixed(1),
    };
  },

  async getNutritionStats(userId: string, days = 7) {
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    type NutritionStat = {
      calories: number;
      protein?: number | null;
      carbs?: number | null;
      fats?: number | null;
    };
    const logs = (await nutritionRepository.findForStats(
      userId,
      startDate,
    )) as NutritionStat[];
    const totalCalories = logs.reduce((sum, l) => sum + l.calories, 0);
    const totalProtein = logs.reduce((sum, l) => sum + (l.protein || 0), 0);
    const totalCarbs = logs.reduce((sum, l) => sum + (l.carbs || 0), 0);
    const totalFats = logs.reduce((sum, l) => sum + (l.fats || 0), 0);

    return {
      totalCalories,
      totalProtein,
      totalCarbs,
      totalFats,
      averageCaloriesPerDay: Math.round(totalCalories / days),
      averageProteinPerDay: Math.round(totalProtein / days),
      averageCarbsPerDay: Math.round(totalCarbs / days),
      averageFatsPerDay: Math.round(totalFats / days),
    };
  },

  /**
     * Roadmap P3.1 "Muscle heatmap" (docs/features/MUSCLE_HEATMAP_IMPACT_ANALYSIS.md).
     * `range`: "7d" | "30d" | "cycle" (cửa sổ TrainingCycle ACTIVE thật của người dùng,
     * tới hôm nay) | "custom" (from/to tường minh). Logic chấm điểm/trọng số nằm trong
     * muscle-heatmap.util.ts thuần, có unit test — hàm này chỉ xác định cửa sổ ngày và
     * thực hiện các phép join DB thật.
     */
  async getMuscleHeatmap(
    userId: string,
    params: { range: "7d" | "30d" | "cycle" | "custom"; from?: string; to?: string },
  ) {
    const today = todayAsScheduleDate();
    let from: Date;
    let to: Date = today;
    let noActiveCycle = false;

    if (params.range === "7d") {
      from = new Date(today);
      from.setUTCDate(from.getUTCDate() - 7);
    } else if (params.range === "30d") {
      from = new Date(today);
      from.setUTCDate(from.getUTCDate() - 30);
    } else if (params.range === "cycle") {
      try {
        const { cycle } = await trainingCycleService.getActiveCycle(userId);
        from = cycle.startDate;
        to = cycle.endDate < today ? cycle.endDate : today;
      } catch (err: any) {
        if (err?.status !== 404) throw err;
        noActiveCycle = true;
        from = today;
        to = today;
      }
    } else {
      // "custom" — parse theo cùng cách an toàn múi giờ như mọi ngày khác trong
      // codebase (không bao giờ new Date(dateOnlyString) — xem lịch sử lỗi thật của
      // chính phiên này về đúng lỗi parse đó).
      const parsedFrom = parseDateOnlyUtc(params.from);
      const parsedTo = parseDateOnlyUtc(params.to);
      if (!parsedFrom || !parsedTo) throw { status: 400, message: "custom range requires valid from/to (YYYY-MM-DD)" };
      from = parsedFrom;
      to = parsedTo;
    }

    if (noActiveCycle) {
      return { range: params.range, from: scheduledDateLabel(from), to: scheduledDateLabel(to), noActiveCycle: true, muscles: [] };
    }

    // Các set WORKING (không bao giờ WARMUP) đã hoàn thành thật trong cửa sổ, gom theo
    // bài tập — OR có bao gồm null là có chủ ý: `not` của Prisma trên cột nullable không
    // hiển nhiên, nên viết tường minh thay vì tin ngầm.
    const sets = await prisma.workoutSet.findMany({
      where: {
        completed: true,
        OR: [{ setType: null }, { setType: { not: "WARMUP" } }],
        workoutExercise: { workout: { userId, date: { gte: from, lte: to } } },
      },
      select: { workoutExercise: { select: { exerciseId: true } } },
    });

    const workingSetCountByExerciseId = new Map<string, number>();
    for (const s of sets) {
      const id = s.workoutExercise.exerciseId;
      workingSetCountByExerciseId.set(id, (workingSetCountByExerciseId.get(id) ?? 0) + 1);
    }

    const exerciseIds = [...workingSetCountByExerciseId.keys()];
    const muscleLinkRows = exerciseIds.length
      ? await prisma.exerciseMuscle.findMany({
          where: { exerciseId: { in: exerciseIds } },
          select: { exerciseId: true, muscleId: true, role: true },
        })
      : [];
    const muscleLinksByExerciseId = new Map<string, MuscleLink[]>();
    for (const row of muscleLinkRows) {
      const list = muscleLinksByExerciseId.get(row.exerciseId) ?? [];
      list.push({ muscleId: row.muscleId, role: row.role as "primary" | "secondary" });
      muscleLinksByExerciseId.set(row.exerciseId, list);
    }

    const scores = computeMuscleScores(workingSetCountByExerciseId, muscleLinksByExerciseId);
    const intensities = normalizeToIntensity(scores);

    const muscleIds = [...scores.keys()];
    const muscleRows = muscleIds.length
      ? await prisma.muscle.findMany({ where: { id: { in: muscleIds } } })
      : [];
    const muscles = muscleRows
      .map((m) => ({
        muscleId: m.id,
        code: m.code,
        nameVi: m.nameVi,
        nameEn: m.nameEn,
        anatomyRegion: m.anatomyRegion,
        score: Math.round((scores.get(m.id) ?? 0) * 100) / 100,
        intensity: intensities.get(m.id) ?? 0,
      }))
      .sort((a, b) => b.score - a.score);

    return { range: params.range, from: scheduledDateLabel(from), to: scheduledDateLabel(to), noActiveCycle: false, muscles };
  },

  /**
     * Roadmap P3.2 "Activity heatmap" (docs/features/ACTIVITY_HEATMAP_IMPACT_ANALYSIS.md).
     * Trả mọi ngày lịch trong [from, to] cùng trạng thái đã phân loại
     * (hoặc null cho ngày tương lai — xem doc của classifyDayState).
     */
  async getActivityHeatmap(userId: string, from: Date, to: Date) {
    const todayLabel = scheduledDateLabel(todayAsScheduleDate());

    const [schedulesAtDate, schedulesMovedAway] = await Promise.all([
      prisma.workoutSchedule.findMany({
        where: { userId, date: { gte: from, lte: to } },
        select: { date: true, status: true },
      }),
      prisma.workoutSchedule.findMany({
        where: { userId, originalPlannedDate: { gte: from, lte: to, not: null } },
        select: { originalPlannedDate: true },
      }),
    ]);

    const statusByDateLabel = new Map(schedulesAtDate.map((s) => [scheduledDateLabel(s.date), s.status]));
    const movedAwayDateLabels = new Set(
      schedulesMovedAway.filter((s) => s.originalPlannedDate).map((s) => scheduledDateLabel(s.originalPlannedDate!)),
    );

    const days: Array<{ date: string; state: ActivityDayState | null }> = [];
    const cursor = new Date(from);
    while (cursor <= to) {
      const dateLabel = scheduledDateLabel(cursor);
      const state = classifyDayState({
        dateLabel,
        todayLabel,
        scheduleStatusAtDate: statusByDateLabel.get(dateLabel) ?? null,
        hasOriginalPlanMovedAway: movedAwayDateLabels.has(dateLabel),
      });
      days.push({ date: dateLabel, state });
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }

    return { from: scheduledDateLabel(from), to: scheduledDateLabel(to), days };
  },

  /**
     * Roadmap P3.2 "Activity heatmap" — chi tiết ngày khi bấm vào. Dùng lại NGUYÊN
     * workoutService.getSessionSummary cho dữ liệu PR thật (đúng logic mà màn hoàn thành
     * cuối buổi đã dùng) — không bao giờ một cách cài PR thứ hai có thể lệch.
     */
  async getActivityDayDetail(userId: string, dateLabel: string) {
    const parsed = parseDateOnlyUtc(dateLabel);
    if (!parsed) throw { status: 400, message: "date must be YYYY-MM-DD" };

    const todayLabel = scheduledDateLabel(todayAsScheduleDate());
    const schedule = await prisma.workoutSchedule.findFirst({
      where: { userId, date: parsed },
    });

    const movedAway = schedule
      ? false
      : !!(await prisma.workoutSchedule.findFirst({ where: { userId, originalPlannedDate: parsed } }));

    const state = classifyDayState({
      dateLabel,
      todayLabel,
      scheduleStatusAtDate: schedule?.status ?? null,
      hasOriginalPlanMovedAway: movedAway,
    });

    if (!schedule?.workoutId) {
      return { date: dateLabel, state, workout: null, volumeKg: null, durationMinutes: null, prs: [], rpeAverage: null, rirAverage: null, notes: schedule?.notes ?? null };
    }

    const workout = await prisma.workout.findUnique({ where: { id: schedule.workoutId } });
    if (!workout) {
      return { date: dateLabel, state, workout: null, volumeKg: null, durationMinutes: null, prs: [], rpeAverage: null, rirAverage: null, notes: schedule.notes ?? null };
    }

    // Volume/RPE/RIR tính trực tiếp từ các dòng WorkoutSet thật theo từng set — KHÔNG
    // từ totalVolumeKg của getSessionSummary, vốn cộng các field TỔNG THỂ thô
    // weight/reps/sets của WorkoutExercise (một giá trị phẳng cho mỗi bài, giả định mọi set
    // giống nhau). Phát hiện thật khi viết integration test của tính năng này: một workout
    // log theo từng set (UX log hiện tại thật của app — xem P1.1 Smart Set-by-Set Prefill
    // của roadmap) không nhất thiết điền các field tổng đó, nên volume của getSessionSummary
    // bị đếm thiếu (ở test này xuống tận 0) đúng với dữ liệu thay đổi theo từng set mà cả
    // tính năng này tồn tại để trực quan hóa chính xác. Cộng thẳng các dòng WorkoutSet vừa
    // chính xác hơn VỪA là quy ước "set-by-set là nguồn sự thật" đã có của codebase
    // (recomputeScheduleProgress, đường commit import P2...) — không phải mẫu mới bịa ra.
    const sets = await prisma.workoutSet.findMany({
      where: { completed: true, workoutExercise: { workoutId: workout.id } },
      select: { weight: true, reps: true, rpe: true, rir: true },
    });
    const exerciseCount = await prisma.workoutExercise.count({ where: { workoutId: workout.id } });
    const volumeKg = sets.reduce((sum, s) => (s.weight != null && s.reps != null ? sum + s.weight * s.reps : sum), 0);
    const rpeValues = sets.map((s) => s.rpe).filter((v): v is number => v != null);
    const rirValues = sets.map((s) => s.rir).filter((v): v is number => v != null);
    const average = (values: number[]) => (values.length ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10 : null);

    // PR vẫn dùng lại NGUYÊN từ getSessionSummary — phép so đó (set đơn tốt nhất so với
    // tốt nhất trước đó, theo e1RM) đúng bất kể hạn chế của field tổng ở trên, vì nó chỉ
    // cần một set tốt nhất, không cần một tổng.
    let prs: any[] = [];
    try {
      const summary = await workoutService.getSessionSummary(userId, workout.id);
      prs = (summary as any)?.prs ?? [];
    } catch {
      // Không bao giờ chặn phần còn lại của chi tiết nếu bản thân phần tóm tắt lỗi.
    }

    return {
      date: dateLabel,
      state,
      workout: { id: workout.id, name: workout.name, exerciseCount },
      volumeKg: Math.round(volumeKg * 10) / 10,
      durationMinutes: workout.duration ?? null,
      prs,
      rpeAverage: average(rpeValues),
      rirAverage: average(rirValues),
      notes: workout.notes ?? schedule.notes ?? null,
    };
  },

  /**
     * Roadmap P3.3 "Exercise progress charts" (§ 23,
     * docs/features/EXERCISE_PROGRESS_CHARTS_IMPACT_ANALYSIS.md). Một điểm dữ liệu cho mỗi
     * buổi (workout) thật mà người dùng này đã log các set hoàn thành cho bài này, sắp từ cũ
     * đến mới. Mọi field tính trực tiếp từ các dòng `WorkoutSet` thật qua hàm thuần
     * `computeSessionProgressPoint` — xem doc của util đó về lý do việc chặn theo chế độ
     * ("không vẽ tạ ở nơi không có nghĩa") để cho frontend chứ không làm ở đây.
     *
     * Khả năng nhìn thấy theo cùng quy tắc mà tra cứu catalog của `import.service.ts` đã dùng
     * cho "bài tập người dùng này được tham chiếu": một bài `SYSTEM` công khai, hoặc một bài
     * `USER_CUSTOM` do người dùng này sở hữu. Một bài `USER_CUSTOM` của người khác trả 404 —
     * cùng phản hồi "không tìm thấy" như một id không tồn tại, không bao giờ làm lộ sự tồn
     * tại của bài riêng tư.
     */
  async getExerciseProgress(
    userId: string,
    exerciseId: string,
    params: { from?: string; to?: string },
  ) {
    const exercise = await prisma.exercise.findFirst({
      where: {
        id: exerciseId,
        archivedAt: null,
        OR: [{ source: "SYSTEM" }, { source: "USER_CUSTOM", ownerId: userId }],
      },
      select: { id: true, exerciseName: true, loggingMode: true },
    });
    if (!exercise) throw { status: 404, message: "Exercise not found" };

    let from: Date | undefined;
    let to: Date | undefined;
    if (params.from || params.to) {
      const parsedFrom = parseDateOnlyUtc(params.from);
      const parsedTo = parseDateOnlyUtc(params.to);
      if (!parsedFrom || !parsedTo) {
        throw { status: 400, message: "from and to must both be provided as YYYY-MM-DD" };
      }
      from = parsedFrom;
      to = parsedTo;
    }

    const workoutExercises = await prisma.workoutExercise.findMany({
      where: {
        exerciseId,
        workout: {
          userId,
          ...(from && to ? { date: { gte: from, lte: to } } : {}),
        },
      },
      select: {
        workoutId: true,
        workout: { select: { date: true } },
        workoutSets: {
          where: { completed: true },
          select: { weight: true, reps: true, durationSeconds: true, distanceMeters: true },
        },
      },
    });

    // Một workout có thể mang nhiều dòng WorkoutExercise cho cùng một bài (vd log lại
    // sau trong cùng buổi) — gom theo workoutId để mọi set hoàn thành thật của bài này
    // trong buổi đó tạo thành một điểm buổi gộp, không bao giờ bị tách thành hai "buổi"
    // giả trên cùng một ngày thật.
    const setsByWorkoutId = new Map<string, { date: Date; sets: CompletedSetInput[] }>();
    for (const we of workoutExercises) {
      const entry = setsByWorkoutId.get(we.workoutId) ?? { date: we.workout.date, sets: [] };
      entry.sets.push(...we.workoutSets);
      setsByWorkoutId.set(we.workoutId, entry);
    }

    const sessions = [...setsByWorkoutId.entries()]
      .filter(([, entry]) => entry.sets.length > 0)
      .map(([workoutId, entry]) =>
        computeSessionProgressPoint(scheduledDateLabel(entry.date), workoutId, entry.sets),
      )
      .sort((a, b) => a.date.localeCompare(b.date));

    return {
      exerciseId: exercise.id,
      exerciseName: exercise.exerciseName,
      loggingMode: exercise.loggingMode,
      from: from ? scheduledDateLabel(from) : null,
      to: to ? scheduledDateLabel(to) : null,
      sessions,
    };
  },
};
