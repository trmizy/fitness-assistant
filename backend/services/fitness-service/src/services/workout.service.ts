// Service của WorkoutProgram (đơn thuốc tập), WorkoutSchedule (lịch thực thi, là liên kết thật program <-> TrainingCycle qua
// trainingCycleId) và log buổi tập (Workout/WorkoutExercise/WorkoutSet). Ngày lịch là nhãn ngày UTC-midnight theo múi giờ app.
// Mọi thao tác ghi đều đi qua guard khóa ngày quá khứ ở server (schedule-lock.util); đổi nội dung program phải tăng WorkoutProgram.version.
import { Queue } from "bullmq";
import { isRedisEnabled } from "../repositories/redis";
import { prisma } from "../repositories/prisma";
import { workoutRepository } from "../repositories/workout.repository";
import { invalidateCycleProgressCache, trainingCycleService } from "./training-cycle.service";
import { assertScheduleDateEditable, todayAsScheduleDate, compareScheduleDate, scheduledDateLabel } from "../utils/schedule-lock.util";
import { buildSequentialScheduleEntries, buildWeekdayScheduleEntries } from "../utils/ai-plan-schedule.util";
import { createPersistentNotification } from "../clients/notification.client";
import { withIdempotentEvent } from "../utils/workout-idempotency.util";
import { estimate1RM } from "../utils/estimated-1rm.util";
import {
  evaluateExerciseProgression,
  type ExercisePerformanceSession,
  type LoggingMode,
  type ExperienceLevel,
} from "./exercise-progression.engine";
import type { CycleDecision } from "./cycle-decision.engine";
import { fetchUserProfile } from "../clients/user.client";
import {
  explainExerciseProgressionSafe,
  type ExplainExerciseProgressionPayload,
} from "../clients/ai.client";
import { exerciseReferenceResolver } from "./exercise-reference-resolver.service";
import { planEquipmentValidatorService } from "./plan-equipment-validator.service";
import type {
  CompleteScheduleExerciseDto,
  CreateManualProgramDto,
  CreateWorkoutDto,
  UpdateWorkoutSetDto,
  ImportAiPlanDto,
  ManualSetPrescriptionDto,
} from "../models/fitness.models";
import { SET_TYPES, SET_SIDES } from "../models/fitness.models";
import { isCorruptedText } from "../utils/corrupted-text.util";

type MappedAiExercise = {
  exerciseId: string;
  order: number;
  sets: number;
  reps: number | null;
  restSeconds: number;
  notes?: string;
};

type MappedAiDay = {
  title: string;
  description?: string;
  exercises: MappedAiExercise[];
};

type SetPrescriptionLike = Partial<ManualSetPrescriptionDto> & {
  setNumber: number;
};

async function resolveScheduleTrainingCycleId(
  tx: any,
  userId: string,
  options: { allowCreate: boolean; startDate: string; durationDays: number; name: string },
): Promise<string | undefined> {
  const [activeCycle, activeRoadmap] = await Promise.all([
    tx.trainingCycle.findFirst({
      where: { userId, status: "ACTIVE", archivedAt: null },
      select: { id: true, roadmapPhaseId: true },
    }),
    tx.fitnessRoadmap.findFirst({
      where: { userId, status: "ACTIVE", archivedAt: null },
      include: {
        phases: {
          where: { status: "ACTIVE" },
          orderBy: { phaseIndex: "asc" },
          take: 1,
        },
      },
    }),
  ]);
  const activePhase = activeRoadmap?.phases?.[0] ?? null;

  if (activeCycle) {
    if (activePhase && activeCycle.roadmapPhaseId !== activePhase.id) {
      // được các app hiển thị nguyên văn ("Chưa đồng bộ được: …"), nên đây là tiếng Việt hiển thị cho người dùng
      throw { status: 409, message: "Chu kỳ tập hiện tại chưa thuộc giai đoạn đang chạy của lộ trình nên chưa lưu được lịch tập. Vui lòng báo hỗ trợ để đồng bộ lại." };
    }
    return activeCycle.id;
  }

  if (activePhase && !options.allowCreate) {
    throw { status: 409, message: "Giai đoạn lộ trình đang chạy chưa có chu kỳ tập. Mở Lộ trình và bắt đầu chu kỳ trước khi lưu lịch tập." };
  }
  if (!options.allowCreate) return undefined;

  const cycle = await trainingCycleService.startCycle(
    userId,
    null,
    options.startDate,
    options.durationDays,
    {
      name: options.name,
      configuration: activePhase
        ? { roadmapPhaseType: activePhase.phaseType, roadmapPhaseId: activePhase.id }
        : undefined,
    },
    undefined,
    tx,
  );

  if (!activePhase) return cycle.id;

  const latest = await tx.trainingCycle.findFirst({
    where: { roadmapPhaseId: activePhase.id },
    orderBy: { sequenceInPhase: "desc" },
    select: { sequenceInPhase: true },
  });
  const sequenceInPhase = (latest?.sequenceInPhase ?? 0) + 1;
  const linked = await tx.trainingCycle.update({
    where: { id: cycle.id },
    data: { roadmapPhaseId: activePhase.id, sequenceInPhase },
  });
  return linked.id;
}

const GOAL_LABELS: Record<string, string> = {
  WEIGHT_LOSS: "Giam mo",
  MUSCLE_GAIN: "Tang co",
  MAINTENANCE: "Duy tri",
  ATHLETIC_PERFORMANCE: "Cai thien suc khoe",
  RECOMPOSITION: "Giam mo tang co",
  lose_fat: "Giam mo",
  gain_muscle: "Tang co",
  maintain: "Duy tri",
  improve_health: "Cai thien suc khoe",
};

function goalLabel(goal?: string | null) {
  if (!goal) return "AI";
  return CLEAN_GOAL_LABELS[goal] || GOAL_LABELS[goal] || goal;
}

const CLEAN_GOAL_LABELS: Record<string, string> = {
  WEIGHT_LOSS: "Giam mo",
  MUSCLE_GAIN: "Tang co",
  MAINTENANCE: "Duy tri",
  ATHLETIC_PERFORMANCE: "Cai thien suc khoe",
  RECOMPOSITION: "Giam mo tang co",
  lose_fat: "Giam mo",
  gain_muscle: "Tang co",
  maintain: "Duy tri",
  improve_health: "Cai thien suc khoe",
};

const CLEAN_WEEKDAY_LABELS: Record<number, string> = {
  0: "Chu nhat",
  1: "Thu 2",
  2: "Thu 3",
  3: "Thu 4",
  4: "Thu 5",
  5: "Thu 6",
  6: "Thu 7",
};

const DAY_FALLBACK_TITLES = [
  "Chan + Mong",
  "Nguc + Vai + Tay sau",
  "Lung + Tay truoc",
  "Core + Cardio",
  "Than tren",
  "Than duoi",
  "Hoi phuc chu dong",
];

function sanitizeImportedText(value?: string | null, fallback?: string) {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  if (isCorruptedText(trimmed)) return fallback;
  return trimmed;
}

function sanitizeImportedDayTitle(value: string | undefined, dayIndex: number) {
  const fallback = DAY_FALLBACK_TITLES[dayIndex % DAY_FALLBACK_TITLES.length];
  return sanitizeImportedText(value, fallback) || fallback;
}

function sanitizeImportedExerciseNote(value?: string | null) {
  return sanitizeImportedText(
    value,
    "Tap trung vao ky thuat dung, kiem soat nhip tap va tang tien tu tu.",
  );
}

function buildSetPrescriptionsForExercise(exercise: {
  sets?: number | null;
  reps?: number | null;
  weight?: number | null;
  restSeconds?: number | null;
  setPrescriptions?: SetPrescriptionLike[] | null;
}) {
  const setCount = Math.max(1, Number(exercise.sets) || 1);
  const provided = new Map<number, SetPrescriptionLike>();
  for (const prescription of exercise.setPrescriptions ?? []) {
    if (prescription?.setNumber >= 1 && prescription.setNumber <= setCount) {
      provided.set(prescription.setNumber, prescription);
    }
  }

  return Array.from({ length: setCount }, (_unused, index) => {
    const setNumber = index + 1;
    const source = provided.get(setNumber);
    return {
      setNumber,
      targetReps: source?.targetReps ?? exercise.reps ?? null,
      targetWeight: source?.targetWeight ?? exercise.weight ?? null,
      targetRpe: source?.targetRpe ?? null,
      targetRir: source?.targetRir ?? null,
      targetSetType: source?.targetSetType ?? null,
      targetTempo: source?.targetTempo ?? null,
      targetDurationSeconds: source?.targetDurationSeconds ?? null,
      targetDistanceMeters: source?.targetDistanceMeters ?? null,
      isAmrap: source?.isAmrap ?? false,
      minReps: source?.minReps ?? null,
      restSeconds: source?.restSeconds ?? exercise.restSeconds ?? null,
      notes: source?.notes ?? null,
    };
  });
}

function prescriptionForSet(programExercise: any, setNumber: number) {
  const prescriptions = Array.isArray(programExercise?.setPrescriptions)
    ? programExercise.setPrescriptions
    : [];
  const matched = prescriptions.find((prescription: any) => prescription.setNumber === setNumber);
  if (matched) return matched;
  return {
    targetReps: programExercise.reps ?? null,
    targetWeight: programExercise.weight ?? null,
    targetRpe: null,
    targetRir: null,
    targetSetType: null,
    targetTempo: null,
    targetDurationSeconds: programExercise.duration ?? null,
    targetDistanceMeters: null,
  };
}

const PROGRAM_EXERCISE_INCLUDE = {
  exercise: true,
  setPrescriptions: { orderBy: { setNumber: "asc" as const } },
};

/**
 * Workout Plan Review: WorkoutProgram.version là phiên bản ĐƠN ĐIỆU của đơn thuốc có thể review của một program (tên/mục tiêu, tiêu đề
 * ngày, bài tập + thứ tự, sets/reps/nghỉ/mức tạ, đơn thuốc theo set, superset). Mọi thay đổi nội dung đó PHẢI gọi hàm này trong
 * CÙNG transaction với lần ghi nội dung, để việc tăng version và việc sửa cùng commit (hoặc cùng rollback). UPDATE lấy khóa dòng program,
 * đúng thứ mà guard phê duyệt của PT (SELECT … FOR SHARE trên dòng này) tuần tự hóa theo: một lần sửa hoặc commit trước phê duyệt
 * (phê duyệt bị từ chối, vì cũ) hoặc chờ tới khi phê duyệt commit (khi đó phê duyệt được đọc là outdated).
 * Không bao giờ giảm hay đặt lại, và không bao giờ gọi cho thay đổi không thuộc nội dung (trạng thái/archive/lịch/log).
 */
async function bumpProgramVersion(tx: Pick<typeof prisma, "workoutProgram">, programId: string) {
  await tx.workoutProgram.update({ where: { id: programId }, data: { version: { increment: 1 } } });
}

type WorkoutProgressSummary = {
  sessionId: string | null;
  workoutId: string | null;
  planId: string | null;
  dayId: string | null;
  exerciseId?: string | null;
  programExerciseId?: string | null;
  exerciseCompleted?: boolean;
  completedExercises: number;
  totalExercises: number;
  completedSets: number;
  totalSets: number;
  progressPercent: number;
  sessionStatus: "not_started" | "in_progress" | "completed";
  dayStatus: "not_started" | "in_progress" | "completed";
  completedAt: Date | null;
  trainingCycleId?: string | null;
};

function progressPercent(
  completedExercises: number,
  totalExercises: number,
): number {
  return totalExercises === 0
    ? 0
    : Math.round((completedExercises / totalExercises) * 100);
}

function isWorkoutExerciseCompleted(workoutExercise: any): boolean {
  const sets = Array.isArray(workoutExercise?.workoutSets)
    ? workoutExercise.workoutSets
    : [];
  return sets.length > 0 && sets.every((set: any) => set.completed === true);
}

async function createStartedWorkoutForSchedule(
  tx: any,
  schedule: any,
  userId: string,
) {
  if (!schedule.programDay?.exercises?.length) {
    throw { status: 400, message: "Schedule has no planned exercises" };
  }

  return tx.workout.create({
    data: {
      userId,
      name:
        schedule.programDay.title || `Workout ${formatDateOnly(schedule.date)}`,
      description: schedule.programDay.description || null,
      date: schedule.date,
      exercises: {
        create: schedule.programDay.exercises.map(
          (programExercise: any, index: number) => ({
            exerciseId: programExercise.exerciseId,
            programExerciseId: programExercise.id,
            // Snapshot bảo vệ lịch sử (Gate 4, doc schema của exerciseNameSnapshot) — điền
            // lúc tạo để việc đổi tên/phân loại lại bài tập về sau không bao giờ làm đổi
            // retroactive những gì set đã log này hiển thị. Trước đây chỉ được migration
            // backfill một lần cho các dòng có sẵn; mọi WorkoutExercise MỚI từ đó về sau
            // đều bị để null âm thầm (phát hiện qua số backfill snapshot của
            // postMigrationIntegrityCheck.ts vẫn tăng sau migration).
            exerciseNameSnapshot: programExercise.exercise?.exerciseName ?? null,
            sets: Number(programExercise.sets) || 1,
            reps: programExercise.reps ?? null,
            duration: programExercise.duration ?? null,
            weight: programExercise.weight ?? null,
            notes: programExercise.notes ?? null,
            order: programExercise.order ?? index + 1,
            workoutSets: {
              create: Array.from(
                { length: Number(programExercise.sets) || 1 },
                (_unused, setIndex) => {
                  const prescription = prescriptionForSet(programExercise, setIndex + 1);
                  return {
                    setNumber: setIndex + 1,
                    reps: prescription.targetReps ?? programExercise.reps ?? null,
                    weight: prescription.targetWeight ?? programExercise.weight ?? null,
                    rpe: prescription.targetRpe ?? null,
                    rir: prescription.targetRir ?? null,
                    setType: prescription.targetSetType ?? null,
                    tempo: prescription.targetTempo ?? null,
                    durationSeconds:
                      prescription.targetDurationSeconds ??
                      programExercise.duration ??
                      null,
                    distanceMeters: prescription.targetDistanceMeters ?? null,
                    isAmrap: prescription.isAmrap,
                    amrapMinReps: prescription.minReps,
                    completed: false,
                  };
                },
              ),
            },
          }),
        ),
      },
    },
  });
}

async function recomputeScheduleProgress(
  tx: any,
  scheduleId: string,
  userId: string,
  patch: Partial<WorkoutProgressSummary> = {},
  options: { sessionDurationMinutes?: number } = {},
) {
  const schedule = await tx.workoutSchedule.findFirst({
    where: { id: scheduleId, userId },
    include: {
      workout: {
        include: {
          exercises: {
            include: { workoutSets: true },
            orderBy: { order: "asc" },
          },
        },
      },
      programDay: {
        include: {
          program: { select: { id: true } },
          exercises: { orderBy: { order: "asc" }, include: PROGRAM_EXERCISE_INCLUDE },
        },
      },
    },
  });
  if (!schedule) throw { status: 404, message: "Schedule not found" };

  const plannedExercises = schedule.programDay?.exercises ?? [];
  const loggedExercises = schedule.workout?.exercises ?? [];
  const completedByProgramExerciseId = new Set(
    loggedExercises
      .filter(
        (exercise: any) =>
          exercise.programExerciseId && isWorkoutExerciseCompleted(exercise),
      )
      .map((exercise: any) => exercise.programExerciseId),
  );
  const fallbackCompletedExerciseIds = new Set(
    loggedExercises
      .filter(
        (exercise: any) =>
          !exercise.programExerciseId && isWorkoutExerciseCompleted(exercise),
      )
      .map((exercise: any) => exercise.exerciseId),
  );

  const totalExercises = plannedExercises.length || loggedExercises.length;
  const completedExercises =
    plannedExercises.length > 0
      ? plannedExercises.filter(
          (exercise: any) =>
            completedByProgramExerciseId.has(exercise.id) ||
            fallbackCompletedExerciseIds.has(exercise.exerciseId),
        ).length
      : loggedExercises.filter(isWorkoutExerciseCompleted).length;
  const totalSets =
    plannedExercises.length > 0
      ? plannedExercises.reduce(
          (sum: number, exercise: any) => sum + (Number(exercise.sets) || 1),
          0,
        )
      : loggedExercises.reduce(
          (sum: number, exercise: any) =>
            sum +
            (Array.isArray(exercise.workoutSets)
              ? exercise.workoutSets.length
              : 0),
          0,
        );
  const completedSets = loggedExercises.reduce(
    (sum: number, exercise: any) =>
      sum +
      (exercise.workoutSets || []).filter((set: any) => set.completed).length,
    0,
  );
  const percent = progressPercent(completedExercises, totalExercises);
  const completed = totalExercises > 0 && completedExercises === totalExercises;
  // PARTIALLY_COMPLETED phân biệt "đã log một số bài thật sự" với "buổi đã bắt
  // đầu nhưng chưa làm gì" — trước đây cả hai đều đọc là IN_PROGRESS, nên buổi đã
  // làm 1/4 bài không phân biệt được với buổi vừa mở. Xem
  // docs/CLOUDCODE_IMPLEMENTATION_AUDIT.md G2 / Known Gaps của docs/workout-log-audit.md.
  // Hợp đồng API bên ngoài (sessionStatus/dayStatus bên dưới) vẫn ánh xạ nó về
  // "in_progress" — chỉ WorkoutSchedule.status được lưu mới có sự phân biệt mịn hơn.
  const status = completed
    ? "COMPLETED"
    : completedExercises > 0
      ? "PARTIALLY_COMPLETED"
      : schedule.workoutId || schedule.startedAt
        ? "IN_PROGRESS"
        : "NOT_STARTED";
  const completedAt = completed ? schedule.completedAt || new Date() : null;

  await tx.workoutSchedule.update({
    where: { id: scheduleId },
    data: {
      status,
      progressPercent: percent,
      totalExercises,
      completedExercises,
      totalSets,
      completedSets,
      completedAt,
      startedAt: schedule.startedAt || (schedule.workoutId ? new Date() : null),
    },
  });

  // Thời lượng buổi: Workout.duration (phút) đã có sẵn — ghi MỘT lần khi buổi vừa hoàn thành và chưa có giá trị.
  // Ưu tiên số phút thật client gửi; không có thì suy từ startedAt→completedAt, kẹp 1..600 phút. Không đổi schema.
  if (completed && schedule.workoutId && schedule.workout && schedule.workout.duration == null) {
    const derived = schedule.startedAt
      ? Math.ceil(((completedAt as Date).getTime() - new Date(schedule.startedAt).getTime()) / 60_000)
      : null;
    const minutes = options.sessionDurationMinutes ?? derived;
    if (minutes != null && Number.isFinite(minutes)) {
      const clamped = Math.min(600, Math.max(1, Math.round(minutes)));
      await tx.workout.update({ where: { id: schedule.workoutId }, data: { duration: clamped } });
      await tx.workoutSchedule.update({ where: { id: scheduleId }, data: { durationSeconds: clamped * 60 } });
    }
  }

  // Adaptive Training Cycle Evaluation: tiến độ buổi này vừa đổi — xóa cache tóm
  // tắt tiến độ cycle nếu buổi được liên kết với một cycle. Fire-and-forget
  // (best-effort, cùng kiểu xóa cache với exercise.repository.ts) để Redis chậm/không
  // khả dụng không bao giờ chặn hay làm lỗi request log buổi tập; TTL 120 giây tự phục hồi.
  if (schedule.trainingCycleId) {
    void invalidateCycleProgressCache(schedule.trainingCycleId).catch(() => {});
  }

  return {
    sessionId: schedule.workoutId,
    workoutId: schedule.workoutId,
    planId: schedule.programDay?.program?.id ?? null,
    dayId: schedule.programDayId,
    completedExercises,
    totalExercises,
    completedSets,
    totalSets,
    progressPercent: percent,
    sessionStatus: completed
      ? "completed"
      : status === "IN_PROGRESS" || status === "PARTIALLY_COMPLETED"
        ? "in_progress"
        : "not_started",
    dayStatus: completed
      ? "completed"
      : status === "IN_PROGRESS" || status === "PARTIALLY_COMPLETED"
        ? "in_progress"
        : "not_started",
    completedAt,
    trainingCycleId: schedule.trainingCycleId ?? null,
    ...patch,
  } satisfies WorkoutProgressSummary;
}

const WEEKDAY_LABELS: Record<number, string> = {
  0: "Chu nhat",
  1: "Thu 2",
  2: "Thu 3",
  3: "Thu 4",
  4: "Thu 5",
  5: "Thu 6",
  6: "Thu 7",
};

// Lỗi thật tìm ra qua một test E2E Gate-6 (fitnessassistant-playwright-e2e/
// tests/25-exercise-muscle-map.spec.ts): hàm này (và parseDateOnly/formatDateOnly
// bên dưới) từng dùng getter/setter LOCAL của Date (getDate/getDay/setDate), thứ
// chỉ cho đúng quy ước lưu "nhãn ngày UTC-midnight" đã ghi (xem doc module của
// src/utils/schedule-lock.util.ts, và giả định tường minh "stored ... as a
// UTC-midnight instant" của __tests__/schedule-lock.util.test.ts) khi múi giờ của
// CHÍNH process đang chạy tình cờ là UTC. Đã xác nhận trực tiếp trên service dev
// thật rằng không phải vậy: yêu cầu startDate "2026-08-20" được lưu thành
// "2026-08-19T17:00:00.000Z" (nửa đêm Ho_Chi_Minh, không phải nửa đêm UTC) — lệch
// đúng một ngày lịch so với những gì mọi nơi đọc cột này (schedule-lock.util.ts, bản
// phản chiếu frontend, formatDateOnly của file này) giả định, nên lịch tạo cho "hôm
// nay" bị khóa như đã qua. Đã đổi sang getter/setter UTC xuyên suốt để giá trị lưu thật
// sự khớp hợp đồng đã ghi, bất kể múi giờ môi trường của process server.
function nextDateForWeekday(
  startDate: Date,
  weekday: number,
  weekOffset: number,
) {
  const plannedDate = new Date(startDate);
  const daysAhead = (weekday - plannedDate.getUTCDay() + 7) % 7;
  plannedDate.setUTCDate(plannedDate.getUTCDate() + daysAhead + weekOffset * 7);
  return plannedDate;
}

/**
 * Sinh các dòng WorkoutSchedule cho một plan AI (dùng chung cho cả program mới lẫn lưu lại program đã có). Số buổi tạo ra == repeatWeeks x số buổi/tuần,
 * không buổi nào trước startDate; một ngày đã bị chiếm (buổi đã hoàn thành còn giữ lại, hoặc chế độ "thêm vào lịch hiện tại") làm buổi mới dời sang tuần/ngày kế
 * tiếp thay vì bị createMany(skipDuplicates) lặng lẽ bỏ (QA 2026-12-22: hứa 12 buổi nhưng chỉ có 11).
 */
async function buildAiPlanScheduleRows(
  tx: any,
  args: {
    userId: string;
    startDate: Date;
    selectedWeekdays?: number[];
    repeatWeeks: number;
    programDays: Array<{ id: string; dayNumber: number }>;
    linkedCycleId: string | undefined;
    sourcePlanId: string;
    planLabel: string;
  },
) {
  const { userId, startDate, selectedWeekdays, repeatWeeks, linkedCycleId, sourcePlanId, planLabel } = args;
  const programDays = [...args.programDays].sort((a, b) => a.dayNumber - b.dayNumber);
  const occupiedRows: Array<{ date: Date }> = await tx.workoutSchedule.findMany({
    where: { userId, date: { gte: startDate } },
    select: { date: true },
  });
  const occupiedDates = occupiedRows.map((row) => formatDateOnly(row.date));
  const entries = selectedWeekdays
    ? buildWeekdayScheduleEntries({ startDate, selectedWeekdays, dayCount: programDays.length, repeatWeeks, occupiedDates })
    : buildSequentialScheduleEntries({ startDate, dayCount: programDays.length, repeatWeeks, occupiedDates });
  const scheduleRows: any[] = [];
  const schedulePreview: any[] = [];
  for (const entry of entries) {
    const day = programDays[entry.dayIndex];
    scheduleRows.push({
      userId,
      date: entry.date,
      trainingCycleId: linkedCycleId,
      programDayId: day.id,
      sourcePlanId,
      sourceType: "AI_PLAN",
      notes: `${planLabel} - Week ${entry.weekIndex + 1} Day ${day.dayNumber}`,
    });
    if (schedulePreview.length < 14) {
      schedulePreview.push({
        date: formatDateOnly(entry.date),
        programDayId: day.id,
        dayLabel:
          entry.weekday !== undefined
            ? CLEAN_WEEKDAY_LABELS[entry.weekday] || WEEKDAY_LABELS[entry.weekday]
            : `Day ${day.dayNumber}`,
      });
    }
  }
  return {
    scheduleRows,
    schedulePreview,
    requestedScheduleCount: scheduleRows.length,
    firstSessionDate: entries.length ? formatDateOnly(entries[0].date) : null,
    lastSessionDate: entries.length ? formatDateOnly(entries[entries.length - 1].date) : null,
  };
}

async function validateExerciseIds(ids: string[], userId: string): Promise<void> {
  if (ids.length === 0) return;
  const result = await exerciseReferenceResolver.validatePlanningExerciseIds(ids, {
    kind: "user",
    userId,
  });
  if (!result.ok) {
    throw { status: 400, message: `Exercise not available: ${result.missing.join(", ")}` };
  }
}

async function validateAiPlanExerciseEquipment(
  userId: string,
  days: Array<{ title?: string; day?: string; exercises: Array<{ exerciseId: string; exerciseName?: string; name?: string }> }>,
): Promise<void> {
  const result = await planEquipmentValidatorService.validate(
    days.map((day, dayIndex) => ({
      day: day.title || day.day || `Day ${dayIndex + 1}`,
      exercises: day.exercises.map((exercise) => ({
        exerciseId: exercise.exerciseId,
        name: exercise.exerciseName || exercise.name,
      })),
    })),
    userId,
  );
  if (!result.valid) {
    throw {
      status: 400,
      message: `AI plan contains exercises unavailable for your equipment: ${result.violations
        .map((violation) => violation.exerciseName || violation.exerciseId)
        .join(", ")}`,
    };
  }
}

// --- Guard khóa ngày quá khứ -------------------------------------------------
// Server là nơi quyết định duy nhất việc dữ liệu log/plan của một ngày còn được
// sửa hay không; kiểu hiển thị khóa/vô hiệu của lịch frontend chỉ là tiện ích UI
// và không bao giờ được là điểm cưỡng chế duy nhất (một client cũ hay lời gọi API
// trực tiếp phải bị từ chối ở đây bất kể lịch hiển thị gì). Mọi điểm vào có ghi bên
// dưới đều xác định WorkoutSchedule.date liên quan (hoặc, với log workout tự do không
// có lịch, `date` của chính workout) và assert nó qua schedule-lock.util trước khi
// đụng tới database.

async function assertWorkoutEditableByWorkoutId(workoutId: string) {
  const schedule = await prisma.workoutSchedule.findFirst({
    where: { workoutId },
    select: { date: true },
  });
  if (schedule) {
    assertScheduleDateEditable(schedule.date);
    return;
  }
  const workout = await prisma.workout.findUnique({
    where: { id: workoutId },
    select: { date: true },
  });
  if (workout) assertScheduleDateEditable(workout.date);
}

export const workoutQueue = isRedisEnabled()
  ? new Queue("workout-generation", {
      connection: {
        host: process.env.REDIS_HOST || "localhost",
        port: parseInt(process.env.REDIS_PORT || "6379"),
      },
    })
  : {
      async add() {
        throw {
          status: 503,
          message:
            "Async workout generation queue is not configured for this deployment",
        };
      },
      async close() {},
    };

// Lõi dùng chung của getExerciseProgression / getExerciseProgressionExplanation —
// xem docs/TRAINING_PROGRESSION_ARCHITECTURE.md §5. Mọi tra cứu bên ngoài (profile,
// cycle active, assessment mới nhất) đều độc lập fail-soft: thiếu profile/cycle/
// assessment thì rơi về mặc định đã ghi của chính engine (trình độ UNKNOWN, quyết
// định cycle null) thay vì làm lỗi cả request — đây là tham khảo/giải thích, không
// bao giờ chặn việc log buổi tập.
async function computeExerciseProgressionInternal(
  userId: string,
  exerciseId: string,
  excludeWorkoutId?: string,
) {
  const exercise = await prisma.exercise.findUnique({
    where: { id: exerciseId },
    select: { exerciseName: true, loggingMode: true },
  });
  if (!exercise) throw { status: 404, message: "Exercise not found" };

  const sessions = await workoutRepository.findRecentCompletedSessionsForExercise(
    userId,
    exerciseId,
    5,
    excludeWorkoutId,
  );
  const recentSessions: ExercisePerformanceSession[] = sessions.map((s) => ({
    date: s.workout.date,
    sets: s.workoutSets.map((set) => ({
      weightKg: set.weight,
      reps: set.reps,
      rir: set.rir,
      rpe: set.rpe,
      durationSeconds: set.durationSeconds,
      distanceMeters: set.distanceMeters,
      completed: true, // repository already filters to completed:true
      setType: set.setType,
      isAmrap: set.isAmrap,
      amrapMinReps: set.amrapMinReps,
    })),
  }));

  const [profile, cycleDecision] = await Promise.all([
    fetchUserProfile(userId).catch(() => null),
    (async () => {
      const activeCycle = await prisma.trainingCycle.findFirst({
        where: { userId, status: "ACTIVE", archivedAt: null },
        select: { id: true },
      });
      if (!activeCycle) return null;
      const latestAssessment = await prisma.cycleAssessment.findFirst({
        where: { cycleId: activeCycle.id, status: "COMPLETED" },
        orderBy: { assessmentVersion: "desc" },
        select: { decision: true },
      });
      return (latestAssessment?.decision as CycleDecision | undefined) ?? null;
    })().catch(() => null),
  ]);

  const experienceLevel: ExperienceLevel = (profile?.experienceLevel as ExperienceLevel) ?? "UNKNOWN";

  const result = evaluateExerciseProgression({
    loggingMode: (exercise.loggingMode as LoggingMode) ?? "REPS_LOAD",
    experienceLevel,
    recentSessions,
    cycleDecision,
  });

  return { exercise, experienceLevel, result };
}

const PROGRESSION_STATUS_LABEL_VI: Record<string, string> = {
  KEEP: "giữ nguyên mức hiện tại",
  INCREASE_LOAD: "tăng tải",
  INCREASE_REPS: "tăng số rep",
  INCREASE_SETS: "tăng số set",
  DELOAD: "giảm tải để phục hồi",
  REVIEW: "xem lại trước khi thay đổi",
  INSUFFICIENT_DATA: "chưa đủ dữ liệu để kết luận",
};

// Phương án dự phòng cục bộ, không AI, chỉ dùng khi chính ai-service không tới
// được (lỗi mạng/timeout ở mức lời gọi HTTP) — khác với, và bổ sung cho, phương án
// dự phòng tất định NỘI BỘ của ai-service (dùng khi ai-service chạy nhưng backend
// LLM thì không). Phản chiếu buildDeterministicFallback của
// exercise-progression-explanation.service.ts bên ai-service để hai đường dự phòng
// đọc giống nhau bất kể tầng nào tạo ra.
function buildLocalDeterministicExplanation(
  exerciseName: string,
  result: { status: string; reasonCodes: string[] },
): string {
  const label = PROGRESSION_STATUS_LABEL_VI[result.status] ?? result.status;
  const reasons = result.reasonCodes.length > 0 ? result.reasonCodes.join(", ") : "dữ liệu buổi tập gần đây";
  return `Hệ thống đề xuất "${label}" cho ${exerciseName}, dựa trên: ${reasons}.`;
}

/**
 * Ánh xạ các ngày của một plan AI vào exercise master (Exercise.id chuẩn) và kiểm tra thiết bị. Dùng chung cho việc import program mới và
 * việc đồng bộ tại chỗ một program đã import, để cả hai áp ĐÚNG cùng quy tắc định danh/thiết bị. Throw 400 (không ghi gì) với bất kỳ
 * bài tập nào không ánh xạ được.
 */
async function mapAiPlanDays(userId: string, weeklySchedule: ImportAiPlanDto["weeklySchedule"]): Promise<MappedAiDay[]> {
    const unmatchedExercises = new Set<string>();
    const mappedDays: MappedAiDay[] = [];
    for (const [dayIndex, day] of weeklySchedule.entries()) {
      const rawTitle =
        day.goal || day.focus || String(day.day ?? "AI Workout Day");
      const title = sanitizeImportedDayTitle(rawTitle, dayIndex);
      const exercises: MappedAiExercise[] = [];

      for (const exercise of day.exercises) {
        const resolved = await exerciseReferenceResolver.resolve(
          {
            exerciseId:
              typeof exercise.exerciseId === "string" && exercise.exerciseId.trim()
                ? exercise.exerciseId
                : undefined,
            name: exercise.name,
          },
          { kind: "user", userId },
        );
        if (!resolved.ok) {
          unmatchedExercises.add(
            `${exercise.exerciseId || exercise.name || "unknown exercise"} (${resolved.code})`,
          );
          continue;
        }

        const parsedReps = Number.parseInt(
          String(exercise.reps).match(/\d+/)?.[0] ?? "",
          10,
        );

        exercises.push({
          exerciseId: resolved.exercise.id,
          order: exercise.order ?? exercises.length + 1,
          sets: exercise.sets,
          reps: Number.isFinite(parsedReps) ? parsedReps : null,
          restSeconds: exercise.restSeconds,
          notes: sanitizeImportedExerciseNote(exercise.note),
        });
      }

      if (exercises.length === 0) {
        unmatchedExercises.add(title);
      }

      const mappedDay = {
        title,
        description: sanitizeImportedText(
          day.cardio || day.notes,
          "Tap trung vao ky thuat dung, kiem soat nhip tap va tang tien tu tu.",
        ),
        exercises,
      };
      mappedDays.push(mappedDay);
    }

    if (unmatchedExercises.size > 0) {
      throw {
        status: 400,
        message: `Unable to map AI exercises to exercise master: ${Array.from(unmatchedExercises).join(", ")}`,
      };
    }

    await validateAiPlanExerciseEquipment(userId, mappedDays);
    return mappedDays;
}

/**
 * Đưa một WorkoutProgram ĐÃ IMPORT về khớp với một plan AI ĐÃ SỬA, tại chỗ (cùng program id, cùng dòng ngày, cùng lịch).
 * Theo từng ngày (khớp theo dayNumber): tiêu đề theo plan; bài tập được đối chiếu theo exerciseId chuẩn để các dòng còn sống giữ id;
 * cái mới được tạo, cái bị bỏ thì xóa. Lịch sử workout đã hoàn thành không bao giờ bị đụng (WorkoutExercise.programExerciseId là tham chiếu
 * thường, không cascade). Trả về việc nội dung có thể review có thật sự đổi không — caller chỉ khi đó mới tăng WorkoutProgram.version
 * trong CÙNG transaction, nên một lần lưu lại y hệt không bao giờ làm mất hiệu lực phê duyệt của PT.
 */
/** Chỉ là điểm chèn cho test (không bao giờ đặt trong code production): chạy trong transaction đồng bộ sau khi nội dung được ghi và trước khi version di chuyển. */
export const programSyncTestHooks: { afterContentSync?: () => void | Promise<void> } = {};

async function syncProgramContentFromAiPlan(
  tx: any,
  program: any,
  mappedDays: MappedAiDay[],
  opts: { replaceExisting: boolean; today: Date },
): Promise<{ changed: boolean; daysFrom: number; daysTo: number }> {
  const days: any[] = [...(program.days ?? [])].sort((x, y) => x.dayNumber - y.dayNumber);
  const daysFrom = days.length;
  const daysTo = mappedDays.length;
  let changed = false;

  // Ít ngày hơn: các ngày bị bỏ (những ngày CUỐI — ngày i của plan là dayNumber i của program, cùng quy tắc xếp lịch dùng) vẫn có thể còn
  // các buổi TƯƠNG LAI CHƯA BẮT ĐẦU. Chỉ được xóa chúng khi client chọn tường minh "thay lịch cũ"; không thì không ghi gì và một xung đột có
  // cấu trúc báo cho client chính xác cái gì sẽ mất. Buổi đã hoàn thành (có workoutId) và log workout không bao giờ bị xóa: một ngày bị bỏ chỉ
  // tách chúng ra (WorkoutSchedule.programDayId là ON DELETE SET NULL).
  const removedDays = days.slice(daysTo);
  if (removedDays.length > 0) {
    if (!opts.replaceExisting) {
      const future = await tx.workoutSchedule.findMany({
        where: { programDayId: { in: removedDays.map((d) => d.id) }, workoutId: null, date: { gte: opts.today } },
        select: { programDayId: true },
      });
      if (future.length > 0) {
        throw {
          status: 409,
          code: "PROGRAM_SYNC_SCHEDULE_CONFLICT",
          message: `Kế hoạch mới có ${daysTo} buổi/tuần (chương trình đang tập có ${daysFrom}). ${future.length} buổi tập chưa diễn ra thuộc các ngày bị bỏ nên chưa thể áp dụng mà không xoá chúng.`,
          details: {
            daysFrom,
            daysTo,
            futureScheduleCount: future.length,
            removedDays: removedDays.map((d) => ({ dayNumber: d.dayNumber, title: d.title, futureScheduleCount: future.filter((s: any) => s.programDayId === d.id).length })),
            resolution: "REPLACE_EXISTING_SCHEDULE",
          },
        };
      }
    }
    await tx.workoutProgramDay.deleteMany({ where: { id: { in: removedDays.map((d) => d.id) } } }); // cascades exercises + set prescriptions
    changed = true;
  }

  for (const [i, wanted] of mappedDays.entries()) {
    const day = days[i];
    if (!day) {
      // Nhiều ngày hơn: các ngày program mới được nối thêm theo thứ tự plan (dayNumber là vị trí trong plan, nên unique (programId, dayNumber) vẫn đúng).
      await tx.workoutProgramDay.create({
        data: {
          programId: program.id,
          dayNumber: i + 1,
          title: wanted.title,
          description: wanted.description,
          exercises: { create: wanted.exercises.map((w, idx) => ({ exerciseId: w.exerciseId, order: w.order ?? idx + 1, sets: w.sets, reps: w.reps ?? null, restSeconds: w.restSeconds ?? null, notes: w.notes ?? null })) },
        },
      });
      changed = true;
      continue;
    }
    if (day.title !== wanted.title) {
      await tx.workoutProgramDay.update({ where: { id: day.id }, data: { title: wanted.title } });
      changed = true;
    }
    const existing: any[] = [...(day.exercises ?? [])].sort((x, y) => (x.order ?? 0) - (y.order ?? 0));
    const used = new Set<string>();
    for (const [idx, w] of wanted.exercises.entries()) {
      const order = w.order ?? idx + 1;
      const match = existing.find((e) => e.exerciseId === w.exerciseId && !used.has(e.id));
      if (match) {
        used.add(match.id);
        const patch: Record<string, unknown> = {};
        if (match.order !== order) patch.order = order;
        if (match.sets !== w.sets) {
          patch.sets = w.sets;
          // Đơn thuốc theo set gắn theo số set: ít set hơn => các đơn thuốc vượt quá số mới sẽ mô tả những set không còn tồn tại.
          if (w.sets < match.sets && (match.setPrescriptions ?? []).some((p: any) => p.setNumber > w.sets)) {
            await tx.workoutProgramExerciseSetPrescription.deleteMany({ where: { programExerciseId: match.id, setNumber: { gt: w.sets } } });
          }
        }
        if ((match.reps ?? null) !== (w.reps ?? null)) patch.reps = w.reps ?? null;
        if ((match.restSeconds ?? null) !== (w.restSeconds ?? null)) patch.restSeconds = w.restSeconds ?? null;
        if ((match.notes ?? null) !== (w.notes ?? null)) patch.notes = w.notes ?? null;
        if (Object.keys(patch).length) { await tx.workoutProgramExercise.update({ where: { id: match.id }, data: patch }); changed = true; }
      } else {
        await tx.workoutProgramExercise.create({ data: { programDayId: day.id, exerciseId: w.exerciseId, order, sets: w.sets, reps: w.reps ?? null, restSeconds: w.restSeconds ?? null, notes: w.notes ?? null } });
        changed = true;
      }
    }
    const removed = existing.filter((e) => !used.has(e.id)).map((e) => e.id);
    if (removed.length) { await tx.workoutProgramExercise.deleteMany({ where: { id: { in: removed } } }); changed = true; }
  }
  return { changed, daysFrom, daysTo };
}

export const workoutService = {
  async listWorkouts(
    userId: string,
    filters: { startDate?: string; endDate?: string; limit?: string },
  ) {
    const where: any = { userId };
    if (filters.startDate || filters.endDate) {
      where.date = {};
      if (filters.startDate) where.date.gte = new Date(filters.startDate);
      if (filters.endDate) where.date.lte = new Date(filters.endDate);
    }
    return workoutRepository.findMany(
      where,
      filters.limit ? parseInt(filters.limit) : 50,
    );
  },

  async getWorkout(id: string, userId: string) {
    const workout = await workoutRepository.findOne(id, userId);
    if (!workout) throw { status: 404, message: "Workout not found" };
    return workout;
  },

  async createWorkout(userId: string, data: CreateWorkoutDto) {
    await validateExerciseIds(data.exercises.map((ex) => ex.exerciseId), userId);
    const workoutData: any = { ...data };
    if ((data as any).scheduleId) {
      const schedule = await prisma.workoutSchedule.findFirst({
        where: { id: (data as any).scheduleId, userId },
      });
      if (!schedule) throw { status: 404, message: "Schedule not found" };
      if (schedule.workoutId)
        throw {
          status: 409,
          message: "Schedule already has a completed workout log",
        };
      assertScheduleDateEditable(schedule.date);
      workoutData.date = schedule.date.toISOString();
    } else if (data.date) {
      assertScheduleDateEditable(new Date(data.date));
    } else {
      // Lỗi thật tìm ra qua chính regression test của phiên này (tái hiện ổn định mỗi
      // ngày khoảng từ nửa đêm đến 7 giờ sáng giờ VN, tức đúng lúc này): để `date` không
      // đặt ở đây làm Prisma áp `Workout.date @default(now())` thô — một instant UTC thật.
      // Mọi ngày KHÁC mà codebase này ghi/so sánh (WorkoutSchedule.date, và mọi chỗ gọi
      // trong chính file này) là NHÃN ngày lịch neo ở UTC-midnight theo
      // APP_SCHEDULE_TIME_ZONE (xem doc module của schedule-lock.util.ts) — một instant
      // thật không cùng giá trị khi ngày VN đã đi trước ngày UTC, điều xảy ra khoảng 7
      // tiếng mỗi ngày. Nhánh dự phòng không-có-lịch của assertWorkoutEditableByWorkoutId
      // khi đó đọc nhãn UTC "hôm qua" đó và khóa ngay một workout người dùng vừa tạo — một
      // SCHEDULE_DATE_LOCKED ("past") sai trên dữ liệu mới tinh, với bất kỳ ai log workout
      // tự do/chưa lên lịch trong khung giờ đó. Sửa bằng dùng cùng helper
      // todayAsScheduleDate() mà mọi chỗ "hôm nay là ngày nào" khác trong codebase đã dùng,
      // thay vì để một instant thô mặc định áp dụng âm thầm ở đây.
      workoutData.date = todayAsScheduleDate().toISOString();
    }
    return workoutRepository.create(userId, workoutData);
  },

  async updateWorkout(id: string, userId: string, data: CreateWorkoutDto) {
    const existing = await workoutRepository.findOne(id, userId);
    if (!existing) throw { status: 404, message: "Workout not found" };
    await validateExerciseIds(data.exercises.map((ex) => ex.exerciseId), userId);
    const workoutData: any = { ...data };
    if ((data as any).scheduleId) {
      const schedule = await prisma.workoutSchedule.findFirst({
        where: { id: (data as any).scheduleId, userId },
      });
      if (!schedule) throw { status: 404, message: "Schedule not found" };
      if (schedule.workoutId && schedule.workoutId !== id) {
        throw {
          status: 409,
          message: "Schedule already has a completed workout log",
        };
      }
      assertScheduleDateEditable(schedule.date);
      workoutData.date = schedule.date.toISOString();
    } else {
      await assertWorkoutEditableByWorkoutId(id);
    }
    return workoutRepository.update(id, workoutData);
  },

  async deleteWorkout(id: string, userId: string) {
    const workout = await workoutRepository.findOne(id, userId);
    if (!workout) throw { status: 404, message: "Workout not found" };
    await assertWorkoutEditableByWorkoutId(id);
    await workoutRepository.delete(id);
    return { message: "Workout deleted" };
  },

  // Điền sẵn "thành tích lần trước" (docs/TRAINING_PROGRESSION_ARCHITECTURE.md
  // §3, gap analysis P0 #1: đã xác nhận chưa có trước đây — không có endpoint lịch sử
  // theo bài tập nào trong controller này). Trả đúng những gì người dùng đã log lần
  // trước cho bài tập này, theo từng set, không kèm khuyến nghị — caller (UI/AI) không
  // bao giờ được trình bày nó như mục tiêu, chỉ là ngữ cảnh tham khảo ("lần trước bạn làm...").
  async getPreviousPerformance(userId: string, exerciseId: string, excludeWorkoutId?: string) {
    const prior = await workoutRepository.findLastCompletedSetsForExercise(
      userId,
      exerciseId,
      excludeWorkoutId,
    );
    if (!prior) {
      return { exerciseId, hasHistory: false, date: null, sets: [] };
    }
    return {
      exerciseId,
      hasHistory: true,
      date: prior.workout.date,
      sets: prior.workoutSets.map((s) => ({
        setNumber: s.setNumber,
        weightKg: s.weight,
        bodyWeightAtSetKg: s.bodyWeightAtSetKg,
        reps: s.reps,
        rpe: s.rpe,
        rir: s.rir,
        setType: s.setType,
        durationSeconds: s.durationSeconds,
        distanceMeters: s.distanceMeters,
      })),
    };
  },

  // Nối exercise-progression.engine.ts (đã xây và unit test trước đó trong lượt này,
  // nhưng chưa người dùng thật nào dùng tới được cho tới endpoint này — một khoảng trống
  // thật, được ghi nhận trung thực mà lượt này đóng lại) với dữ liệu thật: lịch sử các buổi
  // gần đây, loggingMode của bài tập, experienceLevel của người dùng (qua client
  // fitness-service -> user-service sẵn có, không đụng file của user-service), và quyết định
  // mới nhất của cycle đang active (cho phong bì ưu tiên —
  // docs/TRAINING_PROGRESSION_ARCHITECTURE.md §2). Mọi tra cứu bên ngoài đều độc lập
  // fail-soft: thiếu profile/cycle/assessment thì rơi về mặc định đã ghi của chính engine
  // (trình độ UNKNOWN, quyết định cycle null) thay vì làm lỗi cả request — đây là tham
  // khảo/giải thích, không bao giờ chặn việc log buổi tập.
  async getExerciseProgression(userId: string, exerciseId: string, excludeWorkoutId?: string) {
    const { result } = await computeExerciseProgressionInternal(userId, exerciseId, excludeWorkoutId);
    return { exerciseId, ...result };
  },

  // openGym FINAL P0 CLOSURE PASS — docs/TRAINING_PROGRESSION_ARCHITECTURE.md
  // §5. Anh em TÙY CHỌN, riêng biệt, chậm hơn của getExerciseProgression ở trên:
  // endpoint kia giữ thuần tất định và PHẢI chạy được không cần AI; endpoint này thêm
  // việc nhờ ai-service giải thích quyết định đã tính bằng tiếng Việt tự nhiên.
  // explainExerciseProgressionSafe không bao giờ throw (ai-service sập/timeout -> null), và
  // kể cả khi đó phương thức này vẫn trả một lời giải thích thật dựng cục bộ — AI không bao giờ là
  // phụ thuộc để request thành công, chỉ quyết định văn bản giải thích do LLM viết hay theo mẫu cơ học.
  async getExerciseProgressionExplanation(userId: string, exerciseId: string, excludeWorkoutId?: string) {
    const { exercise, experienceLevel, result } = await computeExerciseProgressionInternal(
      userId,
      exerciseId,
      excludeWorkoutId,
    );

    const payload: ExplainExerciseProgressionPayload = {
      userId,
      exerciseName: exercise.exerciseName,
      loggingMode: (exercise.loggingMode as ExplainExerciseProgressionPayload["loggingMode"]) ?? "REPS_LOAD",
      experienceLevel,
      status: result.status,
      currentPerformance: result.currentPerformance
        ? {
            weightKg: result.currentPerformance.weightKg,
            reps: result.currentPerformance.reps,
            durationSeconds: result.currentPerformance.durationSeconds,
            distanceMeters: result.currentPerformance.distanceMeters,
          }
        : null,
      nextTarget: result.nextTarget,
      reasonCodes: result.reasonCodes,
      cycleContext: result.cycleContext,
    };

    const aiResult = await explainExerciseProgressionSafe(userId, payload);
    if (aiResult) {
      return { exerciseId, ...aiResult };
    }

    // bản thân ai-service không tới được (không chỉ backend LLM của nó) — dùng dự
    // phòng cục bộ không AI để endpoint không bao giờ lỗi chỉ vì AI sập.
    return {
      exerciseId,
      explanation: buildLocalDeterministicExplanation(exercise.exerciseName, result),
      source: "deterministic-fallback" as const,
    };
  },

  async getPRs(userId: string, exerciseId?: string) {
    const where: any = { workout: { userId } };
    if (exerciseId) where.exerciseId = exerciseId;

    const exercises = await workoutRepository.findExercisePRs(
      userId,
      exerciseId,
    );
    return exercises;
  },

  // "Kết thúc buổi tập → hiển thị PR và tiến độ": tóm tắt cuối buổi hiện một lần
  // trên màn hoàn thành của WorkoutLogPage. PR ở đây nghĩa là set tốt nhất của buổi
  // này cho một bài tập vượt mức tốt nhất trước đó của bài đó (theo 1RM ước tính, nên
  // "cùng mức tạ, nhiều rep hơn" được tính là cải thiện, không chỉ mức tạ tuyệt đối
  // nặng hơn) — lần đầu người dùng làm một bài được cố ý KHÔNG gắn cờ PR, vì chưa có gì để vượt qua.
  async getSessionSummary(userId: string, workoutId: string) {
    const workout = await workoutRepository.findOne(workoutId, userId);
    if (!workout) throw { status: 404, message: "Workout not found" };

    const weightedExercises = workout.exercises.filter(
      (ex: any) => ex.weight != null && ex.weight > 0,
    );
    const exerciseIds = [...new Set(weightedExercises.map((ex: any) => ex.exerciseId))] as string[];
    const priorSets = await workoutRepository.findPriorSetsForExercises(
      userId,
      exerciseIds,
      workoutId,
    );

    const priorBestByExercise = new Map<
      string,
      { weight: number; reps: number | null; e1rm: number }
    >();
    for (const s of priorSets as any[]) {
      if (s.weight == null) continue;
      const e1rm = estimate1RM(s.weight, s.reps ?? 0);
      const current = priorBestByExercise.get(s.exerciseId);
      if (!current || e1rm > current.e1rm) {
        priorBestByExercise.set(s.exerciseId, {
          weight: s.weight,
          reps: s.reps ?? null,
          e1rm,
        });
      }
    }

    const sessionBestByExercise = new Map<
      string,
      { weight: number; reps: number | null; e1rm: number; exerciseName: string }
    >();
    for (const ex of weightedExercises as any[]) {
      const e1rm = estimate1RM(ex.weight, ex.reps ?? 0);
      const current = sessionBestByExercise.get(ex.exerciseId);
      if (!current || e1rm > current.e1rm) {
        sessionBestByExercise.set(ex.exerciseId, {
          weight: ex.weight,
          reps: ex.reps ?? null,
          e1rm,
          exerciseName:
            ex.exerciseNameSnapshot || ex.exercise?.exerciseName || "Bài tập",
        });
      }
    }

    const prs: Array<{
      exerciseId: string;
      exerciseName: string;
      prType: "WEIGHT_E1RM" | "REPS";
      weightKg: number | null;
      reps: number | null;
      estimated1RmKg: number | null;
      previousBestWeightKg: number | null;
      previousBestEstimated1RmKg: number | null;
      previousBestReps: number | null;
    }> = [];
    for (const [exerciseId, best] of sessionBestByExercise) {
      const prior = priorBestByExercise.get(exerciseId);
      if (prior && best.e1rm > prior.e1rm) {
        prs.push({
          exerciseId,
          exerciseName: best.exerciseName,
          prType: "WEIGHT_E1RM",
          weightKg: best.weight,
          reps: best.reps,
          estimated1RmKg: Math.round(best.e1rm * 10) / 10,
          previousBestWeightKg: prior.weight,
          previousBestEstimated1RmKg: Math.round(prior.e1rm * 10) / 10,
          previousBestReps: null,
        });
      }
    }

    // Bài không tạ ngoài (bodyweight, weight là null): phép so e1RM ở trên không
    // bao giờ áp dụng cho chúng (estimate1RM cần mức tạ), nên thiếu khối này thì người
    // chỉ tập bodyweight sẽ không bao giờ thấy PR. PR ở đây đơn giản là "nhiều rep hơn
    // mức tốt nhất trước đó của bạn cho bài này" — rep là trục hiệu suất duy nhất có sẵn.
    // Lần đầu làm bài không gắn cờ, cùng quy tắc với đường có tạ ở trên (chưa có gì để vượt qua).
    const bodyweightExercises = workout.exercises.filter(
      (ex: any) => ex.weight == null && ex.reps != null && ex.reps > 0,
    );
    if (bodyweightExercises.length > 0) {
      const bwExerciseIds = [
        ...new Set(bodyweightExercises.map((ex: any) => ex.exerciseId)),
      ] as string[];
      const priorBwSets = await workoutRepository.findPriorBodyweightRepsForExercises(
        userId,
        bwExerciseIds,
        workoutId,
      );
      const priorBestRepsByExercise = new Map<string, number>();
      for (const s of priorBwSets as any[]) {
        if (s.reps == null) continue;
        const current = priorBestRepsByExercise.get(s.exerciseId);
        if (current == null || s.reps > current) {
          priorBestRepsByExercise.set(s.exerciseId, s.reps);
        }
      }

      const sessionBestRepsByExercise = new Map<
        string,
        { reps: number; exerciseName: string }
      >();
      for (const ex of bodyweightExercises as any[]) {
        const current = sessionBestRepsByExercise.get(ex.exerciseId);
        if (!current || ex.reps > current.reps) {
          sessionBestRepsByExercise.set(ex.exerciseId, {
            reps: ex.reps,
            exerciseName:
              ex.exerciseNameSnapshot || ex.exercise?.exerciseName || "Bài tập",
          });
        }
      }

      for (const [exerciseId, best] of sessionBestRepsByExercise) {
        const priorBestReps = priorBestRepsByExercise.get(exerciseId);
        if (priorBestReps != null && best.reps > priorBestReps) {
          prs.push({
            exerciseId,
            exerciseName: best.exerciseName,
            prType: "REPS",
            weightKg: null,
            reps: best.reps,
            estimated1RmKg: null,
            previousBestWeightKg: null,
            previousBestEstimated1RmKg: null,
            previousBestReps: priorBestReps,
          });
        }
      }
    }

    // Volume/số set tính từ các dòng WorkoutSet đã hoàn thành (nguồn sự thật theo từng set — cùng quy ước
    // với stats.service getSessionDetail / recomputeScheduleProgress). Chỉ khi một bài KHÔNG có dòng set nào mới
    // dùng lại field tổng của WorkoutExercise (dữ liệu cũ / log kiểu một dòng cho cả bài). Trước đây luôn dùng
    // field tổng nên buổi log theo từng set báo volume 0 và 0 set trên màn hoàn thành (QA 2026-12-22).
    let totalVolumeKg = 0;
    let totalSets = 0;
    // Tổng reps của các set KHÔNG có tạ ngoài (bài tự trọng) — hiển thị riêng, không phải công thức volume mới.
    let bodyweightReps = 0;
    for (const ex of workout.exercises as any[]) {
      const completedSets = (ex.workoutSets ?? []).filter((set: any) => set.completed);
      if ((ex.workoutSets ?? []).length > 0) {
        totalSets += completedSets.length;
        for (const set of completedSets) {
          if (set.weight != null && set.reps != null) totalVolumeKg += set.weight * set.reps;
          if (!(set.weight > 0) && set.reps != null) bodyweightReps += set.reps;
        }
        continue;
      }
      totalSets += ex.sets ?? 0;
      if (ex.weight != null) totalVolumeKg += ex.weight * (ex.reps ?? 1) * (ex.sets ?? 1);
    }

    return {
      workoutId,
      exerciseCount: workout.exercises.length,
      totalSets,
      totalVolumeKg: Math.round(totalVolumeKg * 10) / 10,
      bodyweightReps,
      prs,
    };
  },

  async updateSet(setId: string, userId: string, data: UpdateWorkoutSetDto, eventId?: string | null) {
    const existing = await workoutRepository.findSetWithOwner(setId, userId);
    if (!existing) throw { status: 404, message: "Set not found" };
    const workoutExerciseForLock = await prisma.workoutExercise.findFirst({
      where: { id: existing.workoutExerciseId, workout: { userId } },
      select: { workoutId: true },
    });
    if (workoutExerciseForLock?.workoutId) {
      await assertWorkoutEditableByWorkoutId(workoutExerciseForLock.workoutId);
    }

    // Roadmap P1.4 "Active-workout offline resilience" — việc cập nhật và việc
    // tính lại tiến độ giờ chạy trong MỘT transaction (trước đây là hai thao tác riêng)
    // cụ thể để kiểm tra idempotency bên dưới nguyên tử với thay đổi: hoặc dòng sổ cái và
    // lần ghi cùng commit, hoặc crash rollback cả hai và retry bắt đầu sạch. Xem doc của
    // workout-idempotency.util.ts.
    return prisma.$transaction((tx) =>
      withIdempotentEvent(
        tx,
        eventId,
        userId,
        data.completed === false ? "SET_UNDONE" : "SET_COMPLETED",
        async () => {
          const { segments, sessionDurationMinutes, ...setData } = data;
          const updated = await tx.workoutSet.update({
            where: { id: setId },
            data: {
              ...setData,
              ...(segments !== undefined
                ? {
                    segments: {
                      deleteMany: {},
                      create: segments,
                    },
                  }
                : {}),
            },
            include: { segments: { orderBy: { segmentNumber: "asc" } } },
          });
          const workoutExercise = await tx.workoutExercise.findFirst({
            where: { id: existing.workoutExerciseId, workout: { userId } },
            select: { workoutId: true, exerciseId: true, programExerciseId: true },
          });
          // Roadmap P1.1 "true set-by-set table UI" — việc tính lại đã chạy ở đây từ
          // trước thay đổi đó, chỉ là kết quả bị bỏ đi. Trả nó cho phép caller hoàn
          // thành set CÒN LẠI CUỐI CÙNG của một bài qua endpoint này (thay vì
          // completeScheduleExercise, vốn sẽ ghi đè giá trị riêng đã log của mọi set ANH EM
          // — xem docs/features/SET_BY_SET_TABLE_UI_IMPACT_ANALYSIS.md) biết cùng
          // completedExercises/totalExercises/progressPercent/status/trainingCycleId mà phản hồi
          // của completeScheduleExercise đã mang, không cần thêm một lượt mạng. `undefined`
          // (hành vi có sẵn) khi set này không gắn với lịch nào (đường log tự do/ad-hoc).
          let progress: Awaited<ReturnType<typeof recomputeScheduleProgress>> | undefined;
          if (workoutExercise?.workoutId) {
            const schedule = await tx.workoutSchedule.findFirst({
              where: { userId, workoutId: workoutExercise.workoutId },
              select: { id: true },
            });
            if (schedule) {
              progress = await recomputeScheduleProgress(
                tx,
                schedule.id,
                userId,
                {
                  sessionId: workoutExercise.workoutId!,
                  workoutId: workoutExercise.workoutId!,
                  exerciseId: workoutExercise.exerciseId,
                  programExerciseId: workoutExercise.programExerciseId ?? undefined,
                },
                { sessionDurationMinutes },
              );
            }
          }
          return { ...updated, progress };
        },
      ),
    );
  },

  // POST /workouts/:id/sets - thêm một set vào workout đã có. Tìm hoặc tạo
  // WorkoutExercise(workoutId, exerciseId), rồi thêm một WorkoutSet mới với
  // set_number kế tiếp của bài đó.
  async addSet(
    workoutId: string,
    userId: string,
    body: {
      exerciseId: string;
      setNumber?: number;
      weight?: number;
      reps?: number;
      rpe?: number;
      rir?: number;
      setType?: string | null;
      tempo?: string | null;
      rangeOfMotion?: string | null;
      side?: string | null;
      painScore?: number | null;
      techniqueNotes?: string | null;
    },
  ) {
    if (body.rpe !== undefined && (body.rpe < 1 || body.rpe > 10)) {
      throw { status: 400, message: "rpe must be between 1 and 10" };
    }
    if (body.rir !== undefined && (body.rir < 0 || body.rir > 5)) {
      throw { status: 400, message: "rir must be between 0 and 5" };
    }
    if (body.setType != null && !SET_TYPES.includes(body.setType as any)) {
      throw {
        status: 400,
        message: `setType must be one of: ${SET_TYPES.join(", ")}`,
      };
    }
    if (body.side != null && !SET_SIDES.includes(body.side as any)) {
      throw { status: 400, message: `side must be one of: ${SET_SIDES.join(", ")}` };
    }
    if (body.painScore != null && (body.painScore < 0 || body.painScore > 10)) {
      throw { status: 400, message: "painScore must be between 0 and 10" };
    }
    if (!body.exerciseId)
      throw { status: 400, message: "exerciseId is required" };

    const workout = await workoutRepository.findOne(workoutId, userId);
    if (!workout) throw { status: 404, message: "Workout not found" };
    await assertWorkoutEditableByWorkoutId(workoutId);

    await validateExerciseIds([body.exerciseId], userId);
    return workoutRepository.appendSet(workoutId, body.exerciseId, body);
  },

  async queueWorkoutGeneration(userId: string, params: any) {
    const job = await workoutQueue.add("generate-workout", {
      userId,
      ...params,
    });
    return { message: "Workout generation started", jobId: job.id };
  },

  async listSchedules(
    userId: string,
    params: { limit?: number; startDate?: string; endDate?: string } = {},
  ) {
    const where: any = {
      userId,
      // Ẩn các ngày giữ chỗ chưa thực hiện của một program đã bỏ (archive) để một plan
      // cũ không còn làm rối lịch sau khi người dùng đổi plan — nhưng một lịch đã có workout
      // hoàn thành thật gắn vào thì LUÔN phải hiện bất kể trạng thái hiện tại của program;
      // đó là lịch sử thật, không phải chỗ giữ cũ, và việc archive một plan sau không bao giờ
      // được làm một buổi đã hoàn thành trong quá khứ biến mất.
      OR: [
        { programDayId: null },
        { programDay: { program: { status: "ACTIVE" } } },
        { workoutId: { not: null } },
      ],
    };
    if (params.startDate || params.endDate) {
      where.date = {};
      if (params.startDate) where.date.gte = parseDateOnly(params.startDate);
      if (params.endDate) where.date.lte = parseDateOnly(params.endDate);
    }
    // Khi có khoảng ngày (truy vấn lịch theo tháng), không giới hạn kết quả bằng một mức
    // mặc định thấp - một tháng 6 ngày tập/tuần có thể có tới ~26 lịch.
    // Chỉ áp giới hạn khi được truyền tường minh (hoặc dự phòng 200 cho an toàn).
    const takeLimit =
      params.startDate || params.endDate
        ? (params.limit ?? 200)
        : (params.limit ?? 20);

    return prisma.workoutSchedule.findMany({
      where,
      orderBy: { date: "asc" },
      take: takeLimit,
      include: {
        workout: true,
        programDay: {
          include: {
            program: {
              select: {
                id: true,
                name: true,
                sourceType: true,
                sourcePlanId: true,
                status: true,
              },
            },
            exercises: {
              include: PROGRAM_EXERCISE_INCLUDE,
              orderBy: { order: "asc" },
            },
            // Roadmap P1.3 "Superset / nhóm bài tập".
            exerciseGroups: {
              include: { members: true },
              orderBy: { order: "asc" },
            },
          },
        },
      },
    });
  },

  async createSchedule(
    userId: string,
    data: { date?: string; programDayId?: string; notes?: string | null },
  ) {
    if (!data.date || !/^\d{4}-\d{2}-\d{2}$/.test(data.date)) {
      throw { status: 400, message: "date must be YYYY-MM-DD" };
    }
    if (!data.programDayId || typeof data.programDayId !== "string") {
      throw { status: 400, message: "programDayId is required" };
    }

    const programDay = await prisma.workoutProgramDay.findFirst({
      where: { id: data.programDayId, program: { userId } },
      include: {
        program: true,
        exercises: {
          include: PROGRAM_EXERCISE_INCLUDE,
          orderBy: { order: "asc" },
        },
      },
    });
    if (!programDay) throw { status: 404, message: "Program day not found" };

    const date = parseDateOnly(data.date);
    const existing = await prisma.workoutSchedule.findFirst({
      where: { userId, date },
      include: {
        workout: true,
        programDay: {
          include: {
            program: true,
            exercises: {
              include: PROGRAM_EXERCISE_INCLUDE,
              orderBy: { order: "asc" },
            },
          },
        },
      },
    });
    if (existing) {
      return { alreadyExists: true, schedule: existing };
    }

    const schedule = await prisma.workoutSchedule.create({
      data: {
        userId,
        date,
        programDayId: data.programDayId,
        sourcePlanId: programDay.program.sourcePlanId,
        sourceType: programDay.program.sourceType || "MANUAL",
        notes:
          typeof data.notes === "string" && data.notes.trim()
            ? data.notes.trim()
            : null,
      },
      include: {
        workout: true,
        programDay: {
          include: {
            program: true,
            exercises: {
              include: PROGRAM_EXERCISE_INCLUDE,
              orderBy: { order: "asc" },
            },
          },
        },
      },
    });

    return { alreadyExists: false, schedule };
  },

  async startSchedule(userId: string, scheduleId: string) {
    return prisma.$transaction(async (tx) => {
      const schedule = await tx.workoutSchedule.findFirst({
        where: { id: scheduleId, userId },
        include: {
          workout: true,
          programDay: {
            include: {
              program: { select: { id: true } },
              exercises: { orderBy: { order: "asc" }, include: PROGRAM_EXERCISE_INCLUDE },
            },
          },
        },
      });
      if (!schedule) throw { status: 404, message: "Schedule not found" };

      let workoutId = schedule.workoutId;
      if (!workoutId) {
        // Chỉ chặn việc *tạo* một buổi hoàn toàn mới cho một ngày quá khứ đã khóa —
        // ngày đã có workout gắn vào thì được phép tiếp tục ở đây (tính lại tiến độ
        // idempotent), vì đó cũng là cách frontend vào lại một buổi có sẵn để hiển thị chỉ
        // đọc. Dữ liệu lịch sử phải xem được kể cả khi đã khóa.
        assertScheduleDateEditable(schedule.date);
        const workout = await createStartedWorkoutForSchedule(
          tx,
          schedule,
          userId,
        );
        workoutId = workout.id;
        await tx.workoutSchedule.update({
          where: { id: schedule.id },
          data: {
            workoutId,
            status: "IN_PROGRESS",
            startedAt: schedule.startedAt || new Date(),
            totalExercises: schedule.programDay?.exercises?.length ?? 0,
            completedExercises: 0,
            totalSets: (schedule.programDay?.exercises ?? []).reduce(
              (sum: number, exercise: any) =>
                sum + (Number(exercise.sets) || 1),
              0,
            ),
            completedSets: 0,
            progressPercent: 0,
          },
        });
      }

      return recomputeScheduleProgress(tx, schedule.id, userId, {
        sessionId: workoutId,
        workoutId,
      });
    });
  },

  async completeScheduleExercise(
    userId: string,
    scheduleId: string,
    programExerciseId: string,
    performed?: CompleteScheduleExerciseDto,
    eventId?: string | null,
  ) {
    // performed mang những gì người dùng THẬT SỰ log trong thẻ "Ghi chép" của
    // WorkoutLogPage (tạ/rep/RPE/RIR) và/hoặc việc đổi bài chỉ trong buổi (SwapExerciseModal)
    // — rơi về giá trị plan kê khi bỏ trống, đúng khớp hành vi cũ (không body). Chỉ các dòng
    // LOG của WorkoutExercise/WorkoutSet bị ảnh hưởng; plannedExercise (dòng
    // WorkoutProgramExercise) không bao giờ bị ghi, nên program/plan gốc và mọi lịch khác
    // không bị đụng.
    if (performed?.exerciseId) {
      await validateExerciseIds([performed.exerciseId], userId);
    }
    // Roadmap P1.4 "Active-workout offline resilience" — xem doc của
    // workout-idempotency.util.ts. eventId tùy chọn, tương thích ngược hoàn toàn với mọi
    // caller hiện có.
    return prisma.$transaction((tx) => withIdempotentEvent(tx, eventId, userId, "EXERCISE_COMPLETED", async () => {
      const schedule = await tx.workoutSchedule.findFirst({
        where: { id: scheduleId, userId },
        include: {
          workout: {
            include: { exercises: { include: { workoutSets: true } } },
          },
          programDay: {
            include: {
              program: { select: { id: true } },
              exercises: { orderBy: { order: "asc" }, include: PROGRAM_EXERCISE_INCLUDE },
            },
          },
        },
      });
      if (!schedule) throw { status: 404, message: "Schedule not found" };
      assertScheduleDateEditable(schedule.date);

      const plannedExercise = schedule.programDay?.exercises?.find(
        (exercise: any) => exercise.id === programExerciseId,
      );
      if (!plannedExercise)
        throw {
          status: 404,
          message: "Planned exercise not found in this schedule",
        };

      let workoutId = schedule.workoutId;
      if (!workoutId) {
        const workout = await createStartedWorkoutForSchedule(
          tx,
          schedule,
          userId,
        );
        workoutId = workout.id;
        await tx.workoutSchedule.update({
          where: { id: schedule.id },
          data: {
            workoutId,
            status: "IN_PROGRESS",
            startedAt: schedule.startedAt || new Date(),
          },
        });
      }
      if (!workoutId)
        throw { status: 500, message: "Workout session could not be started" };

      let workoutExercise = await tx.workoutExercise.findFirst({
        where: { workoutId, programExerciseId },
        include: { workoutSets: true },
      });
      let finalExerciseId: string;

      if (!workoutExercise) {
        // Lần đầu bài này được log — dùng giá trị plan kê làm mặc định
        // (không còn gì khác để dùng).
        const actualExerciseId = performed?.exerciseId ?? plannedExercise.exerciseId;
        const actualWeight = performed?.weight ?? plannedExercise.weight ?? null;
        const actualReps = performed?.reps ?? plannedExercise.reps ?? null;
        const actualNotes = performed?.notes ?? plannedExercise.notes ?? null;
        const actualBodyWeightAtSetKg = performed?.bodyWeightAtSetKg ?? null;
        const actualDurationSeconds = performed?.durationSeconds ?? plannedExercise.duration ?? null;
        const actualDistanceMeters = performed?.distanceMeters ?? null;
        finalExerciseId = actualExerciseId;
        // Snapshot bảo vệ lịch sử (xem comment tương ứng ở createStartedWorkoutForSchedule
        // phía trên) — tên bài tập THỰC SỰ được làm (đổi bài chỉ trong buổi tính là "thực sự
        // được làm", không phải bài được lên kế hoạch ban đầu) tại thời điểm nó được log.
        const actualExerciseName =
          actualExerciseId === plannedExercise.exerciseId
            ? plannedExercise.exercise?.exerciseName ?? null
            : (await tx.exercise.findUnique({ where: { id: actualExerciseId }, select: { exerciseName: true } }))
                ?.exerciseName ?? null;
        workoutExercise = await tx.workoutExercise.create({
          data: {
            workoutId,
            exerciseId: actualExerciseId,
            programExerciseId: plannedExercise.id,
            exerciseNameSnapshot: actualExerciseName,
            sets: Number(plannedExercise.sets) || 1,
            reps: actualReps,
            duration: actualDurationSeconds,
            weight: actualWeight,
            notes: actualNotes,
            order: plannedExercise.order ?? 0,
            workoutSets: {
              create: Array.from(
                { length: Number(plannedExercise.sets) || 1 },
                (_unused, index) => {
                  const prescription = prescriptionForSet(plannedExercise, index + 1);
                  return {
                    setNumber: index + 1,
                    reps: performed?.reps ?? prescription.targetReps ?? actualReps,
                    weight: performed?.weight ?? prescription.targetWeight ?? actualWeight,
                    rpe: performed?.rpe ?? prescription.targetRpe ?? null,
                    rir: performed?.rir ?? prescription.targetRir ?? null,
                    setType: prescription.targetSetType ?? null,
                    tempo: prescription.targetTempo ?? null,
                    bodyWeightAtSetKg: actualBodyWeightAtSetKg,
                    durationSeconds:
                      performed?.durationSeconds ??
                      prescription.targetDurationSeconds ??
                      actualDurationSeconds,
                    distanceMeters:
                      performed?.distanceMeters ??
                      prescription.targetDistanceMeters ??
                      actualDistanceMeters,
                    isAmrap: prescription.isAmrap,
                    amrapMinReps: prescription.minReps,
                    completed: false,
                  };
                },
              ),
            },
          },
          include: { workoutSets: true },
        });
      } else if (performed) {
        // Hoàn thành lại một WorkoutExercise đã log (vd người dùng quay lại và gửi lại,
        // hoặc `startSchedule` đã tạo sẵn dòng này trước khi có bất kỳ lần hoàn thành nào —
        // trường hợp phổ biến trong thực tế) — dùng lại những gì ĐÃ có trên dòng, không phải
        // mặc định ban đầu của plan. Dùng plan ở đây sẽ lặng lẽ hoàn nguyên việc đổi bài chỉ
        // trong buổi (hoặc tạ/RPE/RIR đã log trước đó) ngay khi một lần hoàn thành SAU cho
        // bài này bỏ trống đúng field đó.
        const actualExerciseId = performed.exerciseId ?? workoutExercise.exerciseId;
        const actualWeight = performed.weight ?? workoutExercise.weight ?? null;
        const actualReps = performed.reps ?? workoutExercise.reps ?? null;
        const actualNotes = performed.notes ?? workoutExercise.notes ?? null;
        const existingSet = workoutExercise.workoutSets[0];
        const actualRpe = performed.rpe ?? existingSet?.rpe ?? null;
        const actualRir = performed.rir ?? existingSet?.rir ?? null;
        const actualBodyWeightAtSetKg = performed.bodyWeightAtSetKg ?? existingSet?.bodyWeightAtSetKg ?? null;
        const actualDurationSeconds =
          performed.durationSeconds ?? existingSet?.durationSeconds ?? workoutExercise.duration ?? null;
        const actualDistanceMeters = performed.distanceMeters ?? existingSet?.distanceMeters ?? null;
        finalExerciseId = actualExerciseId;
        // Chỉ giải quyết lại snapshot khi bản thân bài tập thật sự đổi ở lần gửi lại này
        // (đổi bài muộn) — tránh một lần tra cứu thừa ở mỗi lần hoàn thành lại thông thường
        // (sửa tạ/RPE).
        const exerciseNameSnapshotUpdate =
          actualExerciseId === workoutExercise.exerciseId
            ? undefined
            : (await tx.exercise.findUnique({ where: { id: actualExerciseId }, select: { exerciseName: true } }))
                ?.exerciseName ?? null;
        await tx.workoutExercise.update({
          where: { id: workoutExercise.id },
          data: {
            exerciseId: actualExerciseId,
            reps: actualReps,
            weight: actualWeight,
            duration: actualDurationSeconds,
            notes: actualNotes,
            ...(exerciseNameSnapshotUpdate !== undefined ? { exerciseNameSnapshot: exerciseNameSnapshotUpdate } : {}),
          },
        });
        await tx.workoutSet.updateMany({
          where: { workoutExerciseId: workoutExercise.id },
          data: {
            weight: actualWeight,
            reps: actualReps,
            rpe: actualRpe,
            rir: actualRir,
            bodyWeightAtSetKg: actualBodyWeightAtSetKg,
            durationSeconds: actualDurationSeconds,
            distanceMeters: actualDistanceMeters,
          },
        });
      } else {
        // Dòng đã tồn tại và không có override `performed` nào được gửi (dạng gọi cũ không
        // body) — không có gì để đổi, chỉ báo những gì đang có.
        finalExerciseId = workoutExercise.exerciseId;
      }

      await tx.workoutSet.updateMany({
        where: { workoutExerciseId: workoutExercise.id },
        data: { completed: true },
      });

      return recomputeScheduleProgress(
        tx,
        schedule.id,
        userId,
        {
          sessionId: workoutId,
          workoutId,
          exerciseId: finalExerciseId,
          programExerciseId,
          exerciseCompleted: true,
        },
        { sessionDurationMinutes: performed?.sessionDurationMinutes },
      );
    }));
  },

  // Roadmap P1.6 "undo last set" / tiêu chí thoát Milestone P1-A. Cố ý hẹp (xem
  // docs/features/UNDO_LAST_SET_IMPACT_ANALYSIS.md): đưa MỘT bài mà caller chỉ ra về lại
  // chưa hoàn thành, không bao giờ là undo lịch sử nhiều bước chung. recomputeScheduleProgress
  // chính là phép suy diễn mà completeScheduleExercise đã dùng — nó luôn tính lại
  // completedExercises/progressPercent/status từ cờ WorkoutSet.completed hiện tại, nên undo
  // không cần logic đếm song song nào, chỉ lật cờ. Frontend chịu trách nhiệm chỉ đưa ra việc
  // này cho bài vừa hoàn thành gần nhất trong buổi hiện tại (không bao giờ là undo lịch sử
  // sửa chung) — việc phân quyền của chính phương thức này là sở hữu + "bài này hiện đang
  // hoàn thành", cùng ranh giới tin cậy mà completeScheduleExercise đã có cho "bài nào"
  // (cả hai nhận programExerciseId tường minh từ caller).
  async undoCompleteScheduleExercise(
    userId: string,
    scheduleId: string,
    programExerciseId: string,
    eventId?: string | null,
  ) {
    // Roadmap P1.4 "Active-workout offline resilience" — cùng mẫu như
    // completeScheduleExercise ở trên.
    return prisma.$transaction((tx) => withIdempotentEvent(tx, eventId, userId, "EXERCISE_UNDONE", async () => {
      const schedule = await tx.workoutSchedule.findFirst({
        where: { id: scheduleId, userId },
      });
      if (!schedule) throw { status: 404, message: "Schedule not found" };
      assertScheduleDateEditable(schedule.date);
      if (!schedule.workoutId) {
        throw { status: 409, message: "No session has been started for this schedule yet" };
      }

      const workoutExercise = await tx.workoutExercise.findFirst({
        where: { workoutId: schedule.workoutId, programExerciseId },
        include: { workoutSets: true },
      });
      if (!workoutExercise || !isWorkoutExerciseCompleted(workoutExercise)) {
        throw { status: 409, message: "This exercise is not currently marked complete" };
      }

      await tx.workoutSet.updateMany({
        where: { workoutExerciseId: workoutExercise.id },
        data: { completed: false },
      });

      return recomputeScheduleProgress(tx, schedule.id, userId, {
        sessionId: schedule.workoutId,
        workoutId: schedule.workoutId,
        exerciseId: workoutExercise.exerciseId,
        programExerciseId,
        exerciseCompleted: false,
      });
    }));
  },

  async createManualProgram(userId: string, input: CreateManualProgramDto, agent?: { actionId: string }) {
    if (input.days.length !== input.daysPerWeek) {
      throw {
        status: 400,
        message: `days must contain exactly ${input.daysPerWeek} training days`,
      };
    }
    if (input.selectedWeekdays.length !== input.daysPerWeek) {
      throw {
        status: 400,
        message: `selectedWeekdays must contain exactly ${input.daysPerWeek} weekdays`,
      };
    }
    const uniqueWeekdays = new Set(input.selectedWeekdays);
    if (uniqueWeekdays.size !== input.selectedWeekdays.length) {
      throw { status: 400, message: "selectedWeekdays must be unique" };
    }

    const exerciseIds = input.days.flatMap((day) =>
      day.exercises.map((exercise) => exercise.exerciseId),
    );
    await validateExerciseIds([...new Set(exerciseIds)], userId);

    const startDate = parseDateOnly(input.startDate);
    const repeatWeeks = input.repeatWeeks ?? input.durationWeeks;
    const shouldReplace = input.replaceExisting !== false;

    const result = await prisma.$transaction(async (tx) => {
      if (agent) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"agent-plan:" + userId}, 0))`;
        const prior = await tx.workoutProgram.findUnique({ where: { agentActionId: agent.actionId } });
        if (prior) {
          if (prior.userId !== userId) throw { status: 404, message: "Action not found" };
          return { createdProgram: prior, createdScheduleCount: 0, cancelledScheduleCount: 0, skippedDuplicateCount: 0, schedulePreview: [] };
        }
      }
      const linkedCycleId = await resolveScheduleTrainingCycleId(tx, userId, {
        allowCreate: Boolean(agent),
        startDate: input.startDate,
        durationDays: input.durationWeeks * 7,
        name: input.name,
      });
      let cancelledScheduleCount = 0;
      if (shouldReplace) {
        // Xóa TẤT CẢ lịch chưa hoàn thành của người dùng này (mọi ngày, quá khứ hay
        // tương lai), không chỉ những lịch từ startDate mới trở đi. Một dòng lịch có ngày
        // trước ngày bắt đầu của plan mới sẽ sống sót ở đây, rồi vô hình khi program của nó
        // bị archive bên dưới (listSchedules chỉ trả lịch của program ACTIVE) nhưng vẫn
        // chiếm vĩnh viễn ô (userId, date) — skipDuplicates của createMany khi đó lặng lẽ bỏ
        // dòng mới cho đúng ngày đó mãi mãi. Đây chính là lỗi một số ngày trên lịch biến mất
        // sau khi sửa/tạo lại lịch.
        const deleteResult = await (tx.workoutSchedule as any).deleteMany({
          where: {
            userId,
            workoutId: null,
          },
        });
        cancelledScheduleCount = deleteResult.count ?? 0;
      }

      await (tx.workoutProgram as any).updateMany({
        where: { userId, status: "ACTIVE" },
        data: { status: "ARCHIVED", archivedAt: new Date() },
      });

      const createdProgram = await (tx.workoutProgram as any).create({
        data: {
          userId,
          agentActionId: agent?.actionId,
          name: input.name,
          description: "Manual workout program",
          sourceType: "MANUAL",
          goal: input.goal || null,
          durationWeeks: input.durationWeeks,
          daysPerWeek: input.daysPerWeek,
          status: "ACTIVE",
          days: {
            create: input.days.map((day) => ({
              dayNumber: day.dayNumber,
              title: day.title,
              description: day.description || null,
              exercises: {
                create: day.exercises.map((exercise, index) => ({
                  exerciseId: exercise.exerciseId,
                  order: exercise.order ?? index + 1,
                  sets: exercise.sets,
                  reps: exercise.reps,
                  restSeconds: exercise.restSeconds,
                  notes: exercise.notes || null,
                  setPrescriptions: {
                    create: buildSetPrescriptionsForExercise(exercise),
                  },
                })),
              },
            })),
          },
        },
        include: {
          days: {
            include: {
              exercises: {
                include: PROGRAM_EXERCISE_INCLUDE,
                orderBy: { order: "asc" },
              },
              schedules: true,
            },
            orderBy: { dayNumber: "asc" },
          },
        },
      });

      const programDays = [...(createdProgram.days as any[])].sort(
        (a: any, b: any) => a.dayNumber - b.dayNumber,
      );
      const scheduleRows: any[] = [];
      const schedulePreview: any[] = [];

      for (let weekIndex = 0; weekIndex < repeatWeeks; weekIndex += 1) {
        for (const [
          weekdayIndex,
          weekday,
        ] of input.selectedWeekdays.entries()) {
          const day = programDays[weekdayIndex];
          if (!day) continue;
          const plannedDate = nextDateForWeekday(startDate, weekday, weekIndex);
          scheduleRows.push({
            userId,
            date: plannedDate,
            trainingCycleId: linkedCycleId,
            programDayId: day.id,
            sourceType: "MANUAL",
            notes: `${input.name} - Week ${weekIndex + 1} Day ${day.dayNumber}`,
          });
          if (schedulePreview.length < 14) {
            schedulePreview.push({
              date: formatDateOnly(plannedDate),
              programDayId: day.id,
              dayLabel:
                CLEAN_WEEKDAY_LABELS[weekday] || WEEKDAY_LABELS[weekday],
            });
          }
        }
      }

      const createResult = await (tx.workoutSchedule as any).createMany({
        data: scheduleRows,
        skipDuplicates: true,
      });

      if (agent) await tx.recommendationAudit.create({ data: { userId, cycleId: linkedCycleId!, engineVersion: "fitness-agent-v1", decision: "APPLY_TRAINING_PLAN", reasonCodes: ["USER_CONFIRMED"], metricsSnapshot: { actionId: agent.actionId, programId: createdProgram.id } } });
      return {
        createdProgram,
        createdScheduleCount: createResult.count,
        cancelledScheduleCount,
        skippedDuplicateCount: Math.max(
          0,
          scheduleRows.length - createResult.count,
        ),
        schedulePreview,
      };
    }, { timeout: agent ? 30000 : 5000 });

    return {
      success: true,
      message: "Manual workout program created",
      createdProgramId: result.createdProgram.id,
      createdScheduleCount: result.createdScheduleCount,
      cancelledScheduleCount: result.cancelledScheduleCount,
      skippedDuplicateCount: result.skippedDuplicateCount,
      selectedWeekdays: input.selectedWeekdays,
      schedulePreview: result.schedulePreview,
      program: result.createdProgram,
    };
  },

  async getCurrentProgram(userId: string) {
    const program = await prisma.workoutProgram.findFirst({
      where: { userId, status: "ACTIVE", archivedAt: null },
      orderBy: { createdAt: "desc" },
      include: {
        days: {
          include: {
            schedules: {
              where: { userId },
              orderBy: { date: "asc" },
              take: 20,
              include: { workout: true },
            },
            exercises: {
              include: PROGRAM_EXERCISE_INCLUDE,
              orderBy: { order: "asc" },
            },
            // Roadmap P1.3 "Superset / nhóm bài tập".
            exerciseGroups: {
              include: { members: true },
              orderBy: { order: "asc" },
            },
          },
          orderBy: { dayNumber: "asc" },
        },
      },
    });

    if (!program) return null;

    const schedules = await prisma.workoutSchedule.findMany({
      where: {
        userId,
        programDay: { programId: program.id },
      },
      orderBy: { date: "asc" },
      take: 50,
      include: {
        workout: true,
        programDay: {
          include: {
            exercises: {
              include: PROGRAM_EXERCISE_INCLUDE,
              orderBy: { order: "asc" },
            },
          },
        },
      },
    });

    return { ...program, schedules };
  },

  async updateProgram(id: string, userId: string, data: any) {
    const existing = await prisma.workoutProgram.findFirst({
      where: { id, userId },
    });
    if (!existing) throw { status: 404, message: "Program not found" };
    const patch: any = {};
    if (typeof data.name === "string") patch.name = data.name.trim();
    if (typeof data.description === "string" || data.description === null)
      patch.description = data.description;
    if (typeof data.goal === "string" || data.goal === null)
      patch.goal = data.goal;
    if (typeof data.status === "string") {
      if (!["ACTIVE", "INACTIVE", "ARCHIVED", "DRAFT"].includes(data.status)) {
        throw { status: 400, message: "Invalid program status" };
      }
      patch.status = data.status;
      patch.archivedAt = data.status === "ARCHIVED" ? new Date() : null;
    }
    // name/goal là một phần của đơn thuốc đã review: một thay đổi thật tăng version trong cùng một UPDATE đơn (nguyên tử).
    const reviewableChanged =
      (patch.name !== undefined && patch.name !== existing.name) || (patch.goal !== undefined && patch.goal !== existing.goal);
    return prisma.workoutProgram.update({
      where: { id },
      data: reviewableChanged ? { ...patch, version: { increment: 1 } } : patch,
    });
  },

  async deleteProgram(id: string, userId: string) {
    const existing = await prisma.workoutProgram.findFirst({
      where: { id, userId },
    });
    if (!existing) throw { status: 404, message: "Program not found" };
    return prisma.workoutProgram.update({
      where: { id },
      data: { status: "ARCHIVED", archivedAt: new Date() },
    });
  },

  async updateProgramDay(id: string, userId: string, data: any) {
    const existing = await prisma.workoutProgramDay.findFirst({
      where: { id, program: { userId } },
    });
    if (!existing) throw { status: 404, message: "Program day not found" };
    const patch: any = {};
    if (typeof data.title === "string") patch.title = data.title.trim();
    if (typeof data.description === "string" || data.description === null)
      patch.description = data.description;
    if (typeof data.duration === "number" || data.duration === null)
      patch.duration = data.duration;
    // Tiêu đề ngày là nội dung được review; description/duration thì không.
    if (patch.title !== undefined && patch.title !== existing.title) {
      return prisma.$transaction(async (tx) => {
        await bumpProgramVersion(tx, existing.programId);
        return tx.workoutProgramDay.update({ where: { id }, data: patch });
      });
    }
    return prisma.workoutProgramDay.update({
      where: { id },
      data: patch,
    });
  },

  async addProgramExercise(programDayId: string, userId: string, data: any) {
    const day = await prisma.workoutProgramDay.findFirst({
      where: { id: programDayId, program: { userId } },
      include: { _count: { select: { exercises: true } } },
    });
    if (!day) throw { status: 404, message: "Program day not found" };
    if (!data.exerciseId || typeof data.exerciseId !== "string") {
      throw { status: 400, message: "exerciseId is required" };
    }
    await validateExerciseIds([data.exerciseId], userId);

    return prisma.$transaction(async (tx) => {
      await bumpProgramVersion(tx, day.programId);
      return tx.workoutProgramExercise.create({
        data: {
          programDayId,
          exerciseId: data.exerciseId,
          order:
            typeof data.order === "number"
              ? data.order
              : day._count.exercises + 1,
          sets: typeof data.sets === "number" ? data.sets : 3,
          reps: typeof data.reps === "number" ? data.reps : 10,
          restSeconds:
            typeof data.restSeconds === "number" ? data.restSeconds : 90,
          notes: typeof data.notes === "string" ? data.notes : undefined,
          setPrescriptions: {
            create: buildSetPrescriptionsForExercise({
              sets: typeof data.sets === "number" ? data.sets : 3,
              reps: typeof data.reps === "number" ? data.reps : 10,
              restSeconds:
                typeof data.restSeconds === "number" ? data.restSeconds : 90,
              setPrescriptions: Array.isArray(data.setPrescriptions)
                ? data.setPrescriptions
                : undefined,
            }),
          },
        },
        include: PROGRAM_EXERCISE_INCLUDE,
      });
    });
  },

  async updateProgramExercise(id: string, userId: string, data: any) {
    const existing = await prisma.workoutProgramExercise.findFirst({
      where: { id, programDay: { program: { userId } } },
      include: { programDay: { select: { programId: true } } },
    });
    if (!existing) throw { status: 404, message: "Program exercise not found" };

    if (data.exerciseId) {
      await validateExerciseIds([data.exerciseId], userId);
    }

    const patch: any = {};
    if (typeof data.exerciseId === "string") patch.exerciseId = data.exerciseId;
    if (typeof data.order === "number") patch.order = data.order;
    if (typeof data.sets === "number" || data.sets === null)
      patch.sets = data.sets;
    if (typeof data.reps === "number" || data.reps === null)
      patch.reps = data.reps;
    if (typeof data.restSeconds === "number" || data.restSeconds === null)
      patch.restSeconds = data.restSeconds;
    if (typeof data.weight === "number" || data.weight === null)
      patch.weight = data.weight;
    if (typeof data.notes === "string" || data.notes === null)
      patch.notes = data.notes;

    // Mọi thay đổi đơn thuốc thật (hoặc ghi lại đơn thuốc theo set tường minh) là một phiên bản mới có thể review.
    const prescriptionChanged =
      Array.isArray(data.setPrescriptions) ||
      Object.keys(patch).some((k) => (patch as any)[k] !== (existing as any)[k]);

    return prisma.$transaction(async (tx) => {
      if (prescriptionChanged) await bumpProgramVersion(tx, existing.programDay.programId);
      const updated = await tx.workoutProgramExercise.update({
        where: { id },
        data: patch,
      });

      if (Array.isArray(data.setPrescriptions)) {
        await tx.workoutProgramExerciseSetPrescription.deleteMany({
          where: { programExerciseId: id },
        });
        await tx.workoutProgramExerciseSetPrescription.createMany({
          data: buildSetPrescriptionsForExercise({
            sets: updated.sets,
            reps: updated.reps,
            weight: updated.weight,
            restSeconds: updated.restSeconds,
            setPrescriptions: data.setPrescriptions,
          }).map((prescription) => ({
            ...prescription,
            programExerciseId: id,
          })),
        });
      }

      return tx.workoutProgramExercise.findUnique({
        where: { id },
        include: PROGRAM_EXERCISE_INCLUDE,
      });
    });
  },

  async deleteProgramExercise(id: string, userId: string) {
    const existing = await prisma.workoutProgramExercise.findFirst({
      where: { id, programDay: { program: { userId } } },
      include: {
        programDay: { include: { _count: { select: { exercises: true } } } },
      },
    });
    if (!existing) throw { status: 404, message: "Program exercise not found" };
    if (existing.programDay._count.exercises <= 1) {
      throw {
        status: 409,
        message: "Cannot delete the last exercise in a program day",
      };
    }
    return prisma.$transaction(async (tx) => {
      await bumpProgramVersion(tx, existing.programDay.programId);
      return tx.workoutProgramExercise.delete({ where: { id } });
    });
  },

  /**
     * Roadmap P1.3 "Superset / nhóm bài tập"
     * (docs/features/SUPERSET_GROUPING_IMPACT_ANALYSIS.md). Thuần là khái niệm lập kế
     * hoạch của ngày program — không bao giờ đụng WorkoutExercise/WorkoutSet, nên
     * lịch sử đã log không bao giờ gặp rủi ro.
     *
     * Sắp xếp lại các bài của ngày để các thành viên được chọn thành một khối LIÊN
     * TIẾP (theo thứ tự caller chọn), chèn tại vị trí của bài sớm nhất. Đây là có chủ
     * ý, không phải ngẫu nhiên: việc kiểm tra "bài kế tiếp có phải thành viên cùng nhóm"
     * trong buổi tập đang chạy (dùng để chọn đúng thời gian nghỉ) chỉ cần so các mục kề
     * nhau nếu bất biến này đúng ngay từ cách xây, thay vì tìm qua các bài không liên quan.
     */
  async createExerciseGroup(
    userId: string,
    programDayId: string,
    programExerciseIds: string[],
    type: string,
    restBetweenExercisesSeconds?: number | null,
    restAfterRoundSeconds?: number | null,
  ) {
    const VALID_TYPES = ["SUPERSET", "TRISET", "CIRCUIT"];
    if (!VALID_TYPES.includes(type)) {
      throw { status: 400, message: `type must be one of: ${VALID_TYPES.join(", ")}` };
    }
    const uniqueIds = [...new Set(programExerciseIds ?? [])];
    if (uniqueIds.length < 2) {
      throw { status: 400, message: "A group requires at least 2 exercises" };
    }

    const day = await prisma.workoutProgramDay.findFirst({
      where: { id: programDayId, program: { userId } },
      include: {
        exercises: {
          orderBy: { order: "asc" },
          include: { groupMembership: true },
        },
      },
    });
    if (!day) throw { status: 404, message: "Program day not found" };

    const dayExerciseIds = new Set(day.exercises.map((e) => e.id));
    if (uniqueIds.some((id) => !dayExerciseIds.has(id))) {
      throw { status: 400, message: "All exercises must belong to the same program day" };
    }
    const alreadyGrouped = day.exercises.filter(
      (e) => uniqueIds.includes(e.id) && e.groupMembership,
    );
    if (alreadyGrouped.length > 0) {
      throw { status: 409, message: "One or more exercises are already in a group" };
    }

    const selectedSet = new Set(uniqueIds);
    const selectedInCallerOrder = uniqueIds.map((id) => day.exercises.find((e) => e.id === id)!);
    const finalSequence: typeof day.exercises = [];
    let groupInserted = false;
    for (const ex of day.exercises) {
      if (selectedSet.has(ex.id)) {
        if (!groupInserted) {
          finalSequence.push(...selectedInCallerOrder);
          groupInserted = true;
        }
      } else {
        finalSequence.push(ex);
      }
    }

    return prisma.$transaction(async (tx) => {
      await bumpProgramVersion(tx, day.programId); // reorders exercises + adds superset structure => reviewable change
      await Promise.all(
        finalSequence.map((ex, idx) =>
          tx.workoutProgramExercise.update({ where: { id: ex.id }, data: { order: idx } }),
        ),
      );
      const group = await tx.workoutProgramExerciseGroup.create({
        data: {
          programDayId,
          type,
          restBetweenExercisesSeconds: restBetweenExercisesSeconds ?? null,
          restAfterRoundSeconds: restAfterRoundSeconds ?? null,
          members: {
            create: selectedInCallerOrder.map((ex, idx) => ({
              programExerciseId: ex.id,
              order: idx,
            })),
          },
        },
        include: { members: true },
      });
      return group;
    });
  },

  async updateExerciseGroup(
    id: string,
    userId: string,
    data: {
      restBetweenExercisesSeconds?: number | null;
      restAfterRoundSeconds?: number | null;
      type?: string;
    },
  ) {
    const existing = await prisma.workoutProgramExerciseGroup.findFirst({
      where: { id, programDay: { program: { userId } } },
      include: { programDay: { select: { programId: true } } },
    });
    if (!existing) throw { status: 404, message: "Exercise group not found" };
    const VALID_TYPES = ["SUPERSET", "TRISET", "CIRCUIT"];
    if (data.type !== undefined && !VALID_TYPES.includes(data.type)) {
      throw { status: 400, message: `type must be one of: ${VALID_TYPES.join(", ")}` };
    }
    const patch: any = {};
    if (data.type !== undefined) patch.type = data.type;
    if (data.restBetweenExercisesSeconds !== undefined)
      patch.restBetweenExercisesSeconds = data.restBetweenExercisesSeconds;
    if (data.restAfterRoundSeconds !== undefined)
      patch.restAfterRoundSeconds = data.restAfterRoundSeconds;
    return prisma.$transaction(async (tx) => {
      await bumpProgramVersion(tx, existing.programDay.programId); // superset type/rest timing is part of the prescription
      return tx.workoutProgramExerciseGroup.update({
        where: { id },
        data: patch,
        include: { members: true },
      });
    });
  },

  /** Xóa nhóm và chỉ các bản ghi thành viên của nó — các dòng
     * WorkoutProgramExercise bên dưới (và `order` hiện tại của chúng) không bị đụng, nên bỏ
     * nhóm không bao giờ âm thầm xáo lại ngày một lần nữa. */
  async ungroupExercises(id: string, userId: string) {
    const existing = await prisma.workoutProgramExerciseGroup.findFirst({
      where: { id, programDay: { program: { userId } } },
      include: { programDay: { select: { programId: true } } },
    });
    if (!existing) throw { status: 404, message: "Exercise group not found" };
    await prisma.$transaction(async (tx) => {
      await bumpProgramVersion(tx, existing.programDay.programId);
      await tx.workoutProgramExerciseGroup.delete({ where: { id } });
    });
    return { success: true };
  },

  async deleteSchedule(id: string, userId: string) {
    const existing = await prisma.workoutSchedule.findFirst({
      where: { id, userId },
    });
    if (!existing) throw { status: 404, message: "Schedule not found" };
    if (existing.workoutId) {
      throw {
        status: 409,
        message:
          "Cannot delete a schedule that already has a completed workout log",
      };
    }
    assertScheduleDateEditable(existing.date);
    return prisma.workoutSchedule.delete({ where: { id } });
  },

  /**
     * Tường minh "tôi không làm buổi này" — ghi SKIPPED, một giá trị trạng thái đã có
     * trong schema/comment từ đầu nhưng chưa đường code nào từng đặt (xem Known Gaps của
     * docs/workout-log-audit.md / G1 trong docs/CLOUDCODE_IMPLEMENTATION_AUDIT.md). Trước
     * đó, một buổi đến hạn mà chưa từng bắt đầu cứ ở NOT_STARTED mãi, với "bỏ lỡ" chỉ được
     * suy ra tùy nơi gọi (vd adherence của cycle coi mọi lịch quá khứ không COMPLETED là bỏ
     * lỡ) thay vì là một trạng thái hạng nhất truy vấn trực tiếp được.
     *
     * assertScheduleDateEditable đã giới hạn việc này ở "hôm nay" theo chính sách khóa hiện
     * tại (quá khứ bị khóa — đã coi như bỏ lỡ, không cần hành động; tương lai bị khóa —
     * chưa có gì để bỏ qua).
     */
  async skipSchedule(id: string, userId: string, notes?: string) {
    const existing = await prisma.workoutSchedule.findFirst({ where: { id, userId } });
    if (!existing) throw { status: 404, message: "Schedule not found" };
    if (existing.workoutId) {
      throw { status: 409, message: "Cannot skip a schedule that already has a logged workout" };
    }
    assertScheduleDateEditable(existing.date);
    return prisma.workoutSchedule.update({
      where: { id },
      data: { status: "SKIPPED", notes: notes ?? existing.notes },
    });
  },

  /**
     * Hủy tường minh với lý do bắt buộc — khác SKIPPED (một "hôm nay không làm" bình
     * thường) ở chỗ nó là quyết định cấp vận hành để vô hiệu cả buổi (vd đổi plan, chấn
     * thương). Hiện chưa có vai trò coach/admin cho lịch workout (xem Known Gaps của
     * docs/workout-log-audit.md), nên hiện chỉ tự phục vụ — yêu cầu "audit log khi
     * coach/admin ghi đè" chưa áp dụng vì chưa có actor ghi đè nào.
     */
  async cancelSchedule(id: string, userId: string, reason: string) {
    const existing = await prisma.workoutSchedule.findFirst({ where: { id, userId } });
    if (!existing) throw { status: 404, message: "Schedule not found" };
    if (existing.workoutId) {
      throw { status: 409, message: "Cannot cancel a schedule that already has a logged workout" };
    }
    assertScheduleDateEditable(existing.date);
    return prisma.workoutSchedule.update({
      where: { id },
      data: { status: "CANCELLED", notes: reason },
    });
  },

  /**
     * Roadmap P1.2 "Reschedule workout"
     * (docs/features/RESCHEDULE_WORKOUT_IMPACT_ANALYSIS.md) — dời CÙNG buổi logic sang một
     * ngày mới. Cố ý KHÔNG dựng trên assertScheduleDateEditable (vốn giới hạn mọi thao tác
     * khác ở "chỉ hôm nay"): một buổi bỏ lỡ (quá khứ) phải dời được (case 3 trong impact
     * analysis), và buổi tương lai cũng vậy (case 1) — chỉ ngày ĐÍCH bị giới hạn là hôm
     * nay hoặc tương lai. Đây là UPDATE thuần của `date` trên dòng có sẵn (không bao giờ là
     * dòng mới) — xem "Audit findings" của impact analysis để biết vì sao đó không chỉ đơn
     * giản hơn mà còn đúng hơn thiết kế hai dòng / logicalScheduleId, vì
     * @@unique([userId, date]) đã loại hai dòng một ngày và computeAdherence vốn chỉ truy
     * vấn khoảng theo `date` hiện tại.
     */
  async rescheduleSchedule(
    userId: string,
    id: string,
    newDateStr: string,
    reason?: string | null,
  ) {
    if (!newDateStr || !/^\d{4}-\d{2}-\d{2}$/.test(newDateStr)) {
      throw { status: 400, message: "newDate must be YYYY-MM-DD" };
    }
    const existing = await prisma.workoutSchedule.findFirst({ where: { id, userId } });
    if (!existing) throw { status: 404, message: "Schedule not found" };
    // Case 7 ("buổi đã hoàn thành không được dời tùy tiện") + cùng ranh giới tin cậy
    // mà skip/cancel dùng: có workoutId nghĩa là một buổi thật đã bắt đầu/được log. Cũng
    // loại SKIPPED/CANCELLED (cả hai status !== "NOT_STARTED" với workoutId vẫn null) —
    // có chủ ý, xem "Scope boundary" của impact analysis.
    if (existing.workoutId || existing.status !== "NOT_STARTED") {
      throw {
        status: 409,
        message: "Only a not-yet-started, not-skipped/cancelled session can be rescheduled",
      };
    }

    const newDate = parseDateOnly(newDateStr);
    if (compareScheduleDate(newDate, new Date()) === "past") {
      throw { status: 400, message: "Cannot reschedule onto a date in the past" };
    }
    if (newDate.getTime() === existing.date.getTime()) {
      throw { status: 409, message: "This session is already scheduled for that date" };
    }

    const conflict = await prisma.workoutSchedule.findFirst({
      where: { userId, date: newDate, id: { not: id } },
      include: { programDay: { select: { title: true } } },
    });
    if (conflict) {
      throw {
        status: 409,
        message: `You already have "${conflict.programDay?.title ?? "a session"}" scheduled for that date`,
      };
    }

    try {
      const updated = await prisma.workoutSchedule.update({
        where: { id },
        data: {
          date: newDate,
          // Chỉ đặt một lần, ở lần dời ĐẦU TIÊN — không bao giờ bị lần sau ghi đè,
          // nên luôn trỏ về plan gốc thật sự.
          originalPlannedDate: existing.originalPlannedDate ?? existing.date,
          rescheduledAt: new Date(),
          rescheduleReason: reason ?? null,
        },
      });

      // Roadmap P4.1 "Notifications/reminders" (§27) — một bản ghi xác nhận thật, liệt
      // kê được về việc dời lịch (cùng quy ước "bạn vừa làm X, đây là bản ghi" như xác nhận
      // đơn hàng), không phải rào chắn để việc dời lịch thành công (best-effort, xem doc của
      // createPersistentNotification).
      void createPersistentNotification({
        userId,
        text: `Đã dời lịch buổi tập từ ${scheduledDateLabel(existing.date)} sang ${scheduledDateLabel(newDate)}`,
        eventType: "WORKOUT_RESCHEDULED",
        entityId: id,
        link: "/client/workout",
      });

      return updated;
    } catch (error: any) {
      // Phòng thủ: check xung đột tường minh ở trên đã bao trường hợp phổ biến, nhưng
      // một request đồng thời vẫn có thể vượt qua — @@unique([userId, date]) của chính DB
      // mới là bảo đảm thật.
      if (error?.code === "P2002") {
        throw { status: 409, message: "You already have a session scheduled for that date" };
      }
      throw error;
    }
  },

  async importAiPlanToSchedule(userId: string, input: ImportAiPlanDto) {
    const existingProgram = await (prisma.workoutProgram as any).findFirst({
      where: {
        userId,
        sourcePlanId: input.sourcePlanId,
      },
      include: {
        days: {
          include: {
            schedules: true,
            exercises: {
              include: PROGRAM_EXERCISE_INCLUDE,
              orderBy: { order: "asc" },
            },
          },
          orderBy: { dayNumber: "asc" },
        },
      },
    });

    if (existingProgram) {
      // Plan AI đã được SỬA tại chỗ (cùng plan id, version cao hơn) sau khi program này được import: program phải theo nó, nếu không
      // việc lưu lại một plan đã sửa sẽ lặng lẽ giữ nội dung cũ. Việc ánh xạ/kiểm tra (exercise id chuẩn, thiết bị) chạy trước và
      // throw trước khi ghi bất cứ thứ gì.
      const previousAiPlanVersion: number | null = existingProgram.aiPlanVersion ?? null;
      const planIsNewer = input.sourcePlanVersion !== undefined && input.sourcePlanVersion > (previousAiPlanVersion ?? 0);
      const syncDays = planIsNewer ? await mapAiPlanDays(userId, input.weeklySchedule) : null;
      let contentSynced = false;
      const repeatWeeks = input.repeatWeeks ?? input.durationWeeks;
      const startDate = parseDateOnly(input.startDate);
      const selectedWeekdays = input.selectedWeekdays;

      if (selectedWeekdays) {
        const uniqueWeekdays = new Set(selectedWeekdays);
        if (
          uniqueWeekdays.size !== selectedWeekdays.length ||
          selectedWeekdays.length !== input.daysPerWeek
        ) {
          throw {
            status: 400,
            message: `Plan has ${input.daysPerWeek} sessions per week. Please select exactly ${input.daysPerWeek} training days.`,
          };
        }
      }

      const existingExerciseIds = (existingProgram.days as any[]).flatMap((day) =>
        (day.exercises ?? []).map((exercise: any) => exercise.exerciseId),
      );
      await validateExerciseIds(existingExerciseIds, userId);
      await validateAiPlanExerciseEquipment(
        userId,
        (existingProgram.days as any[]).map((day: any) => ({
          title: day.title,
          exercises: (day.exercises ?? []).map((exercise: any) => ({
            exerciseId: exercise.exerciseId,
            name: exercise.exercise?.exerciseName,
          })),
        })),
      );

      const syncInfo = { daysChange: null as { from: number; to: number } | null };
      let appliedPreviousAiPlanVersion: number | null = previousAiPlanVersion;
      const result = await prisma.$transaction(async (tx) => {
        let cancelledScheduleCount = 0;
        // Tuần tự hóa trên dòng program, rồi đánh giá từ một snapshot MỚI: một lần đồng bộ/sửa đồng thời đã commit sau lần đọc trước transaction
        // ở trên sẽ được thấy ở đây, nên một lần retry hay request đua nhau không bao giờ áp lại cùng revision hay xây trên danh sách ngày đã cũ.
        const locked = await tx.$queryRaw<Array<{ version: number; aiPlanVersion: number | null }>>`
          SELECT "version", "ai_plan_version" AS "aiPlanVersion" FROM "workout_programs" WHERE "id" = ${existingProgram.id} AND "user_id" = ${userId} FOR UPDATE`;
        if (!locked[0]) throw { status: 404, message: "Chương trình tập không còn tồn tại" };
        const freshProgram = await (tx.workoutProgram as any).findUniqueOrThrow({
          where: { id: existingProgram.id },
          include: { days: { include: { exercises: { include: PROGRAM_EXERCISE_INCLUDE, orderBy: { order: "asc" } } }, orderBy: { dayNumber: "asc" } } },
        });
        appliedPreviousAiPlanVersion = freshProgram.aiPlanVersion ?? null;
        const applyRevision = syncDays !== null && input.sourcePlanVersion !== undefined && input.sourcePlanVersion > (freshProgram.aiPlanVersion ?? 0);
        if (applyRevision) {
          // Một buổi ĐANG DIỄN RA (bắt đầu hôm nay hoặc hôm qua; buổi chưa xong cũ hơn tính là bị bỏ) tham chiếu các dòng bài tập của program này: viết lại hay xóa chúng dưới chân người dùng sẽ làm mất bài tập giữa buổi.
          const live = await (tx.workoutSchedule as any).count({ where: { userId, status: "IN_PROGRESS", date: { gte: new Date(todayAsScheduleDate().getTime() - 86_400_000) }, programDay: { programId: existingProgram.id } } });
          if (live > 0) throw { status: 409, code: "PROGRAM_SYNC_SESSION_IN_PROGRESS", message: "Bạn đang có một buổi tập diễn ra dở dang. Hãy kết thúc buổi tập đó rồi áp dụng bản kế hoạch mới.", details: { sessionsInProgress: live } };
        }
        const linkedCycleId = await resolveScheduleTrainingCycleId(tx, userId, {
          allowCreate: false,
          startDate: formatDateOnly(startDate),
          durationDays: input.durationWeeks * 7,
          name: input.sourcePlanName || goalLabel(input.goal),
        });
        const shouldReplace = input.replaceExisting !== false;
        if (shouldReplace) {
          // Mọi ngày, không chỉ >= startDate — xem comment tương ứng trong
          // createManualProgram về lý do cận dưới theo ngày ở đây để lại các dòng lịch mồ côi
          // âm thầm biến mất khỏi lịch.
          const deleteResult = await (tx.workoutSchedule as any).deleteMany({
            where: {
              userId,
              workoutId: null,
            },
          });
          cancelledScheduleCount = deleteResult.count ?? 0;
        }

        const otherActivePrograms = await (tx.workoutProgram as any).findMany({
          where: { userId, status: "ACTIVE", id: { not: existingProgram.id } },
          select: { id: true },
        });
        if (otherActivePrograms.length > 0) {
          const otherProgramIds: string[] = otherActivePrograms.map(
            (p: any) => p.id,
          );
          const otherDays = await (tx.workoutProgramDay as any).findMany({
            where: { programId: { in: otherProgramIds } },
            select: { id: true },
          });
          if (otherDays.length > 0) {
            await (tx.workoutSchedule as any).deleteMany({
              where: {
                userId,
                programDayId: { in: otherDays.map((d: any) => d.id) },
                workoutId: null,
              },
            });
          }
        }

        await (tx.workoutProgram as any).updateMany({
          where: {
            userId,
            status: "ACTIVE",
            id: { not: existingProgram.id },
          },
          data: { status: "ARCHIVED", archivedAt: new Date() },
        });

        // Đồng bộ nội dung tại chỗ + tăng version nguyên tử (cùng transaction, cùng khóa dòng mà guard phê duyệt của PT tuần tự hóa theo).
        const outcome = applyRevision
          ? await syncProgramContentFromAiPlan(tx, freshProgram, syncDays!, { replaceExisting: shouldReplace, today: todayAsScheduleDate() })
          : { changed: false, daysFrom: freshProgram.days.length, daysTo: freshProgram.days.length };
        const contentChanged = outcome.changed;
        contentSynced = contentChanged;
        if (outcome.daysFrom !== outcome.daysTo) syncInfo.daysChange = { from: outcome.daysFrom, to: outcome.daysTo };
        if (programSyncTestHooks.afterContentSync) await programSyncTestHooks.afterContentSync();
        // Cập nhật có điều kiện: khóa dòng ở trên làm đây là writer duy nhất, và điều kiện biến mọi bất ngờ thành rollback thay vì mất cập nhật.
        const moved = await (tx.workoutProgram as any).updateMany({
          where: { id: existingProgram.id, version: freshProgram.version },
          data: {
            status: "ACTIVE",
            archivedAt: null,
            // Chỉ đi TIẾN: một client cũ gửi lại phiên bản plan cũ hơn không được hạ mốc (nếu không sau này sẽ áp lại một revision mới hơn và ghi đè các sửa thủ công).
            aiPlanVersion: input.sourcePlanVersion === undefined ? (freshProgram.aiPlanVersion ?? null) : Math.max(input.sourcePlanVersion, freshProgram.aiPlanVersion ?? 0),
            ...(contentChanged ? { version: { increment: 1 }, daysPerWeek: outcome.daysTo } : {}),
          },
        });
        if (moved.count !== 1) throw { status: 409, code: "PROGRAM_CHANGED_CONCURRENTLY", message: "Chương trình tập vừa được cập nhật ở nơi khác. Hãy tải lại rồi áp dụng lại." };
        const program = await (tx.workoutProgram as any).findUniqueOrThrow({
          where: { id: existingProgram.id },
          include: {
            days: {
              include: {
                schedules: true,
                exercises: {
                  include: PROGRAM_EXERCISE_INCLUDE,
                  orderBy: { order: "asc" },
                },
              },
              orderBy: { dayNumber: "asc" },
            },
          },
        });

        const { scheduleRows, schedulePreview, requestedScheduleCount, firstSessionDate, lastSessionDate } = await buildAiPlanScheduleRows(tx, {
          userId,
          startDate,
          selectedWeekdays,
          repeatWeeks,
          programDays: program.days as any[],
          linkedCycleId,
          sourcePlanId: input.sourcePlanId,
          planLabel: input.sourcePlanName || goalLabel(input.goal),
        });

        const createResult =
          scheduleRows.length > 0
            ? await (tx.workoutSchedule as any).createMany({
                data: scheduleRows,
                skipDuplicates: true,
              })
            : { count: 0 };

        return {
          program,
          createdScheduleCount: createResult.count,
          cancelledScheduleCount,
          skippedDuplicateCount: Math.max(
            0,
            scheduleRows.length - createResult.count,
          ),
          requestedScheduleCount,
          firstSessionDate,
          lastSessionDate,
          schedulePreview,
        };
      });

      const totalScheduleCount =
        (result.program.days as any[]).reduce(
          (count: number, day: any) => count + (day.schedules?.length || 0),
          0,
        ) + result.createdScheduleCount;
      return {
        success: true,
        message: "AI plan already saved to workout schedule",
        sourcePlanId: input.sourcePlanId,
        createdProgramId: existingProgram.id,
        createdScheduleCount: result.createdScheduleCount,
        cancelledScheduleCount: result.cancelledScheduleCount,
        skippedDuplicateCount: result.skippedDuplicateCount,
        requestedScheduleCount: result.requestedScheduleCount,
        firstSessionDate: result.firstSessionDate,
        lastSessionDate: result.lastSessionDate,
        alreadyExists: true,
        // Minh bạch cho client: việc lưu plan này có làm đổi program đang được tập không?
        contentSynced,
        previousAiPlanVersion: appliedPreviousAiPlanVersion,
        programVersion: (result.program as any).version,
        // Chỉ có khi revision đổi số ngày tập (client hiển thị "5 -> 3 buổi/tuần").
        ...(syncInfo.daysChange ? { daysChange: syncInfo.daysChange } : {}),
        selectedWeekdays: input.selectedWeekdays,
        schedulePreview: result.schedulePreview,
        totalScheduleCount,
        program: result.program,
      };
    }

    const mappedDays = await mapAiPlanDays(userId, input.weeklySchedule);

    const repeatWeeks = input.repeatWeeks ?? input.durationWeeks;
    const startDate = parseDateOnly(input.startDate);
    const selectedWeekdays = input.selectedWeekdays;

    if (selectedWeekdays) {
      const uniqueWeekdays = new Set(selectedWeekdays);
      if (
        uniqueWeekdays.size !== selectedWeekdays.length ||
        selectedWeekdays.length !== input.daysPerWeek
      ) {
        throw {
          status: 400,
          message: `Plan has ${input.daysPerWeek} sessions per week. Please select exactly ${input.daysPerWeek} training days.`,
        };
      }
    }

    const shouldReplace = input.replaceExisting !== false; // default true

    const result = await prisma.$transaction(async (tx) => {
      let cancelledScheduleCount = 0;
      const linkedCycleId = await resolveScheduleTrainingCycleId(tx, userId, {
        allowCreate: false,
        startDate: formatDateOnly(startDate),
        durationDays: input.durationWeeks * 7,
        name: input.sourcePlanName || goalLabel(input.goal),
      });

      if (shouldReplace) {
        // Xóa TẤT CẢ lịch chưa hoàn thành của người dùng này, mọi ngày — không chỉ từ
        // startDate trở đi. Không giới hạn theo programDayId được vì lịch của các program đã
        // archive cũ vẫn nằm trong DB và ngày của chúng xung đột với ngày mới do
        // @@unique([userId, date]). Cận dưới theo ngày có cùng vấn đề theo chiều ngược lại: một
        // dòng có ngày *trước* startDate mới vẫn sống sót, rồi vô hình khi program của nó bị
        // archive bên dưới (listSchedules chỉ trả lịch của program ACTIVE) mà vẫn chặn vĩnh viễn
        // ngày đó qua skipDuplicates — đúng lỗi một số ngày trên lịch lặng lẽ biến mất sau khi tạo
        // lại plan.
        const deleteResult = await (tx.workoutSchedule as any).deleteMany({
          where: {
            userId,
            workoutId: null, // Keep schedules that have a completed workout log
          },
        });
        cancelledScheduleCount = deleteResult.count ?? 0;

        // Archive mọi program đang ACTIVE của người dùng này
        await (tx.workoutProgram as any).updateMany({
          where: { userId, status: "ACTIVE" },
          data: { status: "ARCHIVED", archivedAt: new Date() },
        });
      } else {
        // Chế độ nối thêm: vẫn archive các program active khác để mỗi lúc chỉ có một program ACTIVE
        await (tx.workoutProgram as any).updateMany({
          where: { userId, status: "ACTIVE" },
          data: { status: "ARCHIVED", archivedAt: new Date() },
        });
      }

      const createdProgram = await (tx.workoutProgram as any).create({
        data: {
          userId,
          name: input.sourcePlanName || `Kế hoạch tập luyện - ${goalLabel(input.goal)}`,
          description: "Lưu từ kế hoạch AI",
          sourcePlanId: input.sourcePlanId,
          sourceType: "AI_PLAN",
          aiPlanVersion: input.sourcePlanVersion ?? null,
          goal: input.goal,
          durationWeeks: input.durationWeeks,
          daysPerWeek: input.daysPerWeek,
          status: "ACTIVE",
          days: {
            create: mappedDays.map((day, dayIndex) => ({
              dayNumber: dayIndex + 1,
              title: day.title,
              description: day.description,
              exercises: {
                create: day.exercises.map((exercise, exerciseIndex) => ({
                  exerciseId: exercise.exerciseId,
                  order: exercise.order || exerciseIndex + 1,
                  sets: exercise.sets,
                  reps: exercise.reps,
                  restSeconds: exercise.restSeconds,
                  notes: exercise.notes,
                })),
              },
            })),
          },
        },
        include: {
          days: {
            include: {
              exercises: {
                include: PROGRAM_EXERCISE_INCLUDE,
                orderBy: { order: "asc" },
              },
              schedules: true,
            },
            orderBy: { dayNumber: "asc" },
          },
        },
      });

      const { scheduleRows, schedulePreview, requestedScheduleCount, firstSessionDate, lastSessionDate } = await buildAiPlanScheduleRows(tx, {
        userId,
        startDate,
        selectedWeekdays,
        repeatWeeks,
        programDays: createdProgram.days as any[],
        linkedCycleId,
        sourcePlanId: input.sourcePlanId,
        planLabel: input.sourcePlanName || goalLabel(input.goal),
      });

      const createResult = await (tx.workoutSchedule as any).createMany({
        data: scheduleRows,
        skipDuplicates: true,
      });

      return {
        createdProgram,
        createdScheduleCount: createResult.count,
        cancelledScheduleCount,
        skippedDuplicateCount: Math.max(
          0,
          scheduleRows.length - createResult.count,
        ),
        requestedScheduleCount,
        firstSessionDate,
        lastSessionDate,
        schedulePreview,
      };
    });

    return {
      success: true,
      message: "AI plan imported to workout schedule",
      sourcePlanId: input.sourcePlanId,
      createdProgramId: result.createdProgram.id,
      createdScheduleCount: result.createdScheduleCount,
      cancelledScheduleCount: result.cancelledScheduleCount,
      skippedDuplicateCount: result.skippedDuplicateCount,
      requestedScheduleCount: result.requestedScheduleCount,
      firstSessionDate: result.firstSessionDate,
      lastSessionDate: result.lastSessionDate,
      alreadyExists: false,
      selectedWeekdays,
      schedulePreview: result.schedulePreview,
      program: result.createdProgram,
    };
  },

  /**
     * Kiểm tra theo lô, chỉ đọc: với mỗi weeklySchedule được đưa vào, TẤT CẢ bài tập của nó có
     * ánh xạ được vào một mục thật trong catalog (theo exerciseId hoặc khớp tên) không? Phản
     * chiếu đúng logic ánh xạ bài tập mà importAiPlanToSchedule cưỡng chế lúc áp dụng — dùng lại
     * exerciseReferenceResolver nghiêm ngặt làm nguồn sự thật duy nhất, chỉ là không dựng cấu
     * trúc program đã ánh xạ và không ghi gì.
     *
     * Tồn tại để browse() của marketplace bên ai-service lọc bỏ các listing (thường là dữ liệu
     * fixture E2E còn sót — "Fixture Exercise 1", "Full body" làm tên bài tập, v.v.) mà nếu không
     * sẽ trả 400 "Unable to map AI exercises to exercise master" ngay khi người dùng thật thử áp
     * dụng — phát hiện trực tiếp khi test luồng marketplace.
     */
  async validateMarketplaceSchedules(
    schedules: Array<{ listingId: string; weeklySchedule: unknown }>,
  ): Promise<Array<{ listingId: string; mappable: boolean; unmatchedExercises: string[] }>> {
    const results: Array<{ listingId: string; mappable: boolean; unmatchedExercises: string[] }> = [];
    for (const { listingId, weeklySchedule } of schedules) {
      const unmatched = new Set<string>();
      const days = Array.isArray(weeklySchedule) ? (weeklySchedule as any[]) : [];
      for (const day of days) {
        const exercises = Array.isArray(day?.exercises) ? day.exercises : [];
        if (exercises.length === 0) {
          unmatched.add(day?.goal || day?.focus || String(day?.day ?? "day"));
          continue;
        }
        for (const exercise of exercises) {
          const resolved = await exerciseReferenceResolver.resolve(
            {
              exerciseId:
                typeof exercise?.exerciseId === "string" && exercise.exerciseId.trim()
                  ? exercise.exerciseId
                  : undefined,
              name: exercise?.name,
            },
            { kind: "public" },
          );
          if (!resolved.ok) {
            unmatched.add(
              `${exercise?.exerciseId || exercise?.name || "unknown exercise"} (${resolved.code})`,
            );
          }
        }
      }
      results.push({ listingId, mappable: unmatched.size === 0, unmatchedExercises: Array.from(unmatched) });
    }
    return results;
  },
};

function parseDateOnly(dateValue?: string) {
  // Không truyền ngày -> "hôm nay", tính CÙNG cách mà chính phép kiểm tra khóa của
  // schedule-lock.util.ts tính "hôm nay" (ngày lịch Ho_Chi_Minh, không phải múi giờ môi
  // trường của process server) — dùng một "hôm nay" KHÁC với cái mà phép kiểm tra khóa so
  // sánh sẽ lặng lẽ tái tạo đúng loại lỗi này cho đường không-truyền-ngày dù đã sửa đường
  // truyền chuỗi ngày tường minh bên dưới.
  if (!dateValue) {
    return todayAsScheduleDate();
  }

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateValue);
  if (!match) {
    return todayAsScheduleDate();
  }

  // UTC — xem doc của nextDateForWeekday để biết lý do: WorkoutSchedule.date phải được
  // lưu là một instant UTC-midnight thật để khớp những gì mọi nơi đọc cột này
  // (schedule-lock.util.ts, bản phản chiếu frontend, formatDateOnly bên dưới) đã giả định.
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
}

function formatDateOnly(date: Date) {
  // UTC — phải khớp quy ước lưu của parseDateOnly ở trên, nếu không một vòng parse ->
  // format sẽ lại lặng lẽ lệch một ngày.
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
