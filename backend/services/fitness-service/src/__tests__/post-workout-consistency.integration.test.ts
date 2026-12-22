import test from "node:test";
import assert from "node:assert/strict";
import { todayAsScheduleDate } from "../utils/schedule-lock.util";

/**
 * Partner QA 2026-12-22 — sau khi kết thúc một buổi tập, các số liệu hiển thị ở nơi khác phải khớp
 * với thứ người dùng vừa làm: volume của cycle, số buổi hoàn thành, "Buổi tập sắp tới".
 * Mỗi test đi qua đường thật mà web dùng (startSchedule → updateSet theo từng set /
 * completeScheduleExercise) rồi đọc lại bằng chính các read model mà trang Lộ trình / Chu kỳ dùng.
 */

const fitnessDatabaseUrl = process.env.FITNESS_DATABASE_URL || process.env.DATABASE_URL || "";
const canUseIntegrationDb = /(_test|postgres-test)/i.test(fitnessDatabaseUrl);
if (process.env.FITNESS_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.FITNESS_DATABASE_URL;
}
const skip = canUseIntegrationDb ? false : "Requires FITNESS_DATABASE_URL or DATABASE_URL pointing at a test database.";

type PrismaClientLike = (typeof import("../repositories/prisma"))["prisma"];
type WorkoutServiceLike = (typeof import("../services/workout.service"))["workoutService"];
type WorkoutQueueLike = (typeof import("../services/workout.service"))["workoutQueue"];
type MetricsEngine = typeof import("../services/cycle-metrics.engine");

let prisma: PrismaClientLike | undefined;
let workoutService: WorkoutServiceLike | undefined;
let workoutQueue: WorkoutQueueLike | undefined;
let metricsEngine: MetricsEngine | undefined;

async function loadModules() {
  if (!prisma) {
    const prismaModule = await import("../repositories/prisma");
    const serviceModule = await import("../services/workout.service");
    metricsEngine = await import("../services/cycle-metrics.engine");
    prisma = prismaModule.prisma;
    workoutService = serviceModule.workoutService;
    workoutQueue = serviceModule.workoutQueue;
  }
  return {
    prisma: prisma!,
    workoutService: workoutService!,
    workoutQueue: workoutQueue!,
    metricsEngine: metricsEngine!,
  };
}

test.after(async () => {
  if (workoutQueue) await workoutQueue.close();
  if (prisma) await prisma.$disconnect();
});

async function cleanup(db: PrismaClientLike, userId: string) {
  await db.workout.deleteMany({ where: { userId } });
  await db.workoutSchedule.deleteMany({ where: { userId } });
  await db.workoutProgram.deleteMany({ where: { userId } });
  await db.trainingCycle.deleteMany({ where: { userId } });
  await db.exercise.deleteMany({ where: { id: { startsWith: userId } } });
}

async function seedCycleWithTodaySchedule(db: PrismaClientLike, userId: string) {
  const exerciseId = `${userId}-ex`;
  await db.exercise.create({
    data: {
      id: exerciseId,
      exerciseName: `Post workout ${exerciseId}`,
      typeOfActivity: "STRENGTH",
      typeOfEquipment: "BARBELL",
      bodyPart: "UPPER_BODY",
      type: "PUSH",
      muscleGroupsActivated: ["chest"],
      instructions: "Test exercise.",
      loggingMode: "REPS_LOAD",
    },
  });
  const today = todayAsScheduleDate();
  const cycle = await db.trainingCycle.create({
    data: {
      userId,
      cycleIndex: 1,
      startDate: today,
      endDate: new Date(today.getTime() + 28 * 86_400_000),
      durationDays: 28,
      status: "ACTIVE",
    },
  });
  const program = await db.workoutProgram.create({
    data: {
      userId,
      name: "Post workout program",
      status: "ACTIVE",
      days: {
        create: {
          dayNumber: 1,
          title: "Ngày 1",
          exercises: { create: [{ exerciseId, order: 1, sets: 2, reps: 8, weight: 50 }] },
        },
      },
    },
    include: { days: { include: { exercises: true } } },
  });
  const schedule = await db.workoutSchedule.create({
    data: {
      userId,
      date: today,
      programDayId: program.days[0].id,
      trainingCycleId: cycle.id,
      sourceType: "INTEGRATION_TEST",
    },
  });
  return { cycle, schedule, programExerciseId: program.days[0].exercises[0].id, exerciseId };
}

test(
  "buổi hoàn thành theo từng set: schedule COMPLETED, adherence và volume của cycle phản ánh đúng",
  { skip },
  async () => {
    const { prisma: db, workoutService: service, metricsEngine: engine } = await loadModules();
    const userId = `post-wk-cycle-it-${Date.now()}`;
    await cleanup(db, userId);
    try {
      const { cycle, schedule, programExerciseId } = await seedCycleWithTodaySchedule(db, userId);
      await service.startSchedule(userId, schedule.id);
      const we = await db.workoutExercise.findFirstOrThrow({
        where: { programExerciseId },
        include: { workoutSets: { orderBy: { setNumber: "asc" } } },
      });
      await service.updateSet(we.workoutSets[0].id, userId, { weight: 60, reps: 8, completed: true });
      const last: any = await service.updateSet(we.workoutSets[1].id, userId, { weight: 70, reps: 6, completed: true });
      assert.equal(last.progress.sessionStatus, "completed");

      const row = await db.workoutSchedule.findUniqueOrThrow({ where: { id: schedule.id } });
      assert.equal(row.status, "COMPLETED");
      assert.ok(row.workoutId, "schedule phải trỏ tới Workout vừa tập");

      const metrics = await engine.computeCycleMetrics({
        cycleId: cycle.id,
        userId,
        planId: null,
        goal: null,
        startDate: cycle.startDate,
        asOf: new Date(),
        inBodyEntries: [],
      });
      assert.equal(metrics.adherenceRate, 1);
      assert.equal(metrics.hasScheduledSessions, true);
      const totalVolume = metrics.weeklyVolumeByMuscleGroup.reduce((s, w) => s + w.totalVolumeKg, 0);
      assert.equal(totalVolume, 60 * 8 + 70 * 6, "volume của cycle = Σ kg×reps của set đã hoàn thành");
    } finally {
      await cleanup(db, userId);
    }
  },
);

test(
  "buổi hoàn thành qua completeScheduleExercise: bấm bắt đầu lại không hạ trạng thái COMPLETED và không đổi workout",
  { skip },
  async () => {
    const { prisma: db, workoutService: service } = await loadModules();
    const userId = `post-wk-restart-it-${Date.now()}`;
    await cleanup(db, userId);
    try {
      const { schedule, programExerciseId } = await seedCycleWithTodaySchedule(db, userId);
      const done: any = await service.completeScheduleExercise(userId, schedule.id, programExerciseId, { weight: 55, reps: 8 });
      assert.equal(done.sessionStatus, "completed");
      const before = await db.workoutSchedule.findUniqueOrThrow({ where: { id: schedule.id } });
      assert.equal(before.status, "COMPLETED");

      const restarted: any = await service.startSchedule(userId, schedule.id);
      assert.equal(restarted.sessionStatus, "completed");
      assert.equal(restarted.workoutId, before.workoutId);
      const after = await db.workoutSchedule.findUniqueOrThrow({ where: { id: schedule.id } });
      assert.equal(after.status, "COMPLETED");
      assert.equal(after.progressPercent, 100);
    } finally {
      await cleanup(db, userId);
    }
  },
);

test(
  "buổi hoàn thành qua createWorkout(scheduleId) rồi bấm bắt đầu lại: trạng thái COMPLETED giữ nguyên",
  { skip },
  async () => {
    const { prisma: db, workoutService: service } = await loadModules();
    const userId = `post-wk-adhoc-it-${Date.now()}`;
    await cleanup(db, userId);
    try {
      const { schedule, exerciseId } = await seedCycleWithTodaySchedule(db, userId);
      const saved: any = await service.createWorkout(userId, {
        scheduleId: schedule.id,
        name: "Buổi tập",
        duration: 40,
        exercises: [{ exerciseId, sets: 2, reps: 8, weight: 50 }],
      } as any);
      const before = await db.workoutSchedule.findUniqueOrThrow({ where: { id: schedule.id } });
      assert.equal(before.status, "COMPLETED");
      assert.equal(before.workoutId, saved.id);

      const restarted: any = await service.startSchedule(userId, schedule.id);
      const after = await db.workoutSchedule.findUniqueOrThrow({ where: { id: schedule.id } });
      assert.equal(after.status, "COMPLETED", `restart hạ trạng thái xuống ${after.status} (${restarted.progressPercent}%)`);
    } finally {
      await cleanup(db, userId);
    }
  },
);

// Ca partner 22/12: khách thêm 1 lịch tay, bắt đầu buổi, chọn tạ 10 kg, ghi 15 set × 8 reps, hoàn thành.
// Mô phỏng đúng các hàm service mà route gọi (createSchedule → startSchedule → updateSet × 15).
async function seedFifteenSetProgram(db: PrismaClientLike, userId: string, planReps: number | null) {
  const exerciseId = `${userId}-ex15`;
  await db.exercise.create({
    data: {
      id: exerciseId,
      exerciseName: `Post workout 15 ${exerciseId}`,
      typeOfActivity: "STRENGTH",
      typeOfEquipment: "BARBELL",
      bodyPart: "UPPER_BODY",
      type: "PUSH",
      muscleGroupsActivated: ["chest"],
      instructions: "Test exercise.",
      loggingMode: "REPS_LOAD",
    },
  });
  const program = await db.workoutProgram.create({
    data: {
      userId,
      name: "15 set program",
      status: "ACTIVE",
      days: {
        create: {
          dayNumber: 1,
          title: "Ngày 1",
          exercises: { create: [{ exerciseId, order: 1, sets: 15, reps: planReps }] },
        },
      },
    },
    include: { days: { include: { exercises: true } } },
  });
  return { programDayId: program.days[0].id, programExerciseId: program.days[0].exercises[0].id };
}

for (const planReps of [8, null] as const) {
  test(
    `ca partner: lịch tay + 15 set tạ 10 kg (reps kế hoạch=${planReps}; kế hoạch không có reps thì client gửi reps thật) → volume = 1200`,
    { skip },
    async () => {
      const { prisma: db, workoutService: service, metricsEngine: engine } = await loadModules();
      const userId = `post-wk-p15-${planReps}-${Date.now()}`;
      await cleanup(db, userId);
      try {
        const { programDayId, programExerciseId } = await seedFifteenSetProgram(db, userId, planReps);
        const today = todayAsScheduleDate();
        const created: any = await service.createSchedule(userId, {
          date: today.toISOString().slice(0, 10),
          programDayId,
        });
        const scheduleId = created.schedule.id as string;
        await service.startSchedule(userId, scheduleId);
        const we = await db.workoutExercise.findFirstOrThrow({
          where: { programExerciseId },
          include: { workoutSets: { orderBy: { setNumber: "asc" } } },
        });
        assert.equal(we.workoutSets.length, 15);
        let last: any;
        for (const set of we.workoutSets) {
          // payload web: weight từ thanh trượt; reps chỉ gửi khi kế hoạch không có reps (UI nay bắt nhập reps thật)
          last = await service.updateSet(set.id, userId, { weight: 10, completed: true, ...(planReps === null ? { reps: 8 } : {}) } as any);
        }
        assert.equal(last.progress.sessionStatus, "completed");
        const stored = await db.workoutSet.findMany({ where: { workoutExerciseId: we.id } });
        assert.ok(stored.every((s) => s.weight === 10), "weight 10 phải nằm trên mọi WorkoutSet");
        console.log(`planReps=${planReps}: reps trên set =`, [...new Set(stored.map((s) => s.reps))]);
        const summary: any = await service.getSessionSummary(userId, last.progress.workoutId);
        const metrics = await engine.computeCycleMetrics({
          cycleId: "none", userId, planId: null, goal: null,
          startDate: new Date(today.getTime() - 86_400_000), asOf: new Date(), inBodyEntries: [],
        });
        const cycleVolume = metrics.weeklyVolumeByMuscleGroup.reduce((s: number, w: any) => s + w.totalVolumeKg, 0);
        console.log(`planReps=${planReps}: summary`, summary.totalSets, summary.totalVolumeKg, "cycle", cycleVolume);
        assert.equal(summary.totalSets, 15);
        assert.equal(summary.totalVolumeKg, 1200);
        assert.equal(cycleVolume, 1200);
      } finally {
        await cleanup(db, userId);
      }
    },
  );
}

test(
  "adherence của cycle chỉ đếm schedule gắn trainingCycleId; buổi thêm tay báo riêng ở extraSessions (cùng nguồn với x/y của Lộ trình)",
  { skip },
  async () => {
    const { prisma: db, workoutService: service } = await loadModules();
    const { computeAdherence } = await import("../services/training-cycle-metrics.service");
    const userId = `post-wk-adh-it-${Date.now()}`;
    await cleanup(db, userId);
    try {
      const { cycle, schedule, programExerciseId } = await seedCycleWithTodaySchedule(db, userId);
      const today = todayAsScheduleDate();
      const day = (offset: number) => new Date(today.getTime() + offset * 86_400_000);
      const programDayId = schedule.programDayId!;
      // 2 buổi tương lai thuộc cycle + 1 buổi thêm tay (không gắn cycle) đã hoàn thành hôm qua
      await db.workoutSchedule.createMany({
        data: [1, 2].map((o) => ({ userId, date: day(o), programDayId, trainingCycleId: cycle.id, sourceType: "INTEGRATION_TEST" })),
      });
      await db.workoutSchedule.create({
        data: { userId, date: day(-1), programDayId, status: "COMPLETED", sourceType: "MANUAL" },
      });
      await service.completeScheduleExercise(userId, schedule.id, programExerciseId, { weight: 40, reps: 8 });

      const adherence = await computeAdherence(userId, null, day(-3), new Date(), cycle.id);
      assert.equal(adherence.basis, "CYCLE_SCHEDULES");
      assert.equal(adherence.completed, 1);
      assert.equal(adherence.total, 1, "chỉ buổi hôm nay của cycle đã đến hạn; 2 buổi tương lai và buổi thêm tay không tính");
      assert.equal(adherence.percent, 100);
      assert.equal(adherence.extraSessions, 1);

      // cùng nguồn với Lộ trình: các schedule gắn cycle = 3, hoàn thành = 1
      const linked = await db.workoutSchedule.findMany({ where: { userId, trainingCycleId: cycle.id } });
      assert.equal(linked.length, 3);
      assert.equal(linked.filter((s) => s.status === "COMPLETED").length, 1);
    } finally {
      await cleanup(db, userId);
    }
  },
);

test(
  "adherence của cycle cũ chưa có schedule nào gắn cycle rơi về đếm theo khoảng ngày (không chia 0)",
  { skip },
  async () => {
    const { prisma: db } = await loadModules();
    const { computeAdherence } = await import("../services/training-cycle-metrics.service");
    const userId = `post-wk-adh-legacy-it-${Date.now()}`;
    await cleanup(db, userId);
    try {
      const { cycle, schedule } = await seedCycleWithTodaySchedule(db, userId);
      await db.workoutSchedule.update({ where: { id: schedule.id }, data: { trainingCycleId: null, status: "COMPLETED" } });
      const legacy = await computeAdherence(userId, null, cycle.startDate, new Date(), cycle.id);
      assert.equal(legacy.basis, "DATE_WINDOW");
      assert.equal(legacy.total, 1);
      assert.equal(legacy.completed, 1);

      await db.workoutSchedule.deleteMany({ where: { userId } });
      const empty = await computeAdherence(userId, null, cycle.startDate, new Date(), cycle.id);
      assert.equal(empty.total, 0);
      assert.equal(empty.percent, null);
    } finally {
      await cleanup(db, userId);
    }
  },
);

test(
  "00:00–07:00 giờ VN: buổi tập hôm nay (nhãn ngày > instant UTC hiện tại) vẫn tính vào adherence và volume",
  { skip },
  async () => {
    const { prisma: db, workoutService: service, metricsEngine: engine } = await loadModules();
    const userId = `post-wk-vn-it-${Date.now()}`;
    await cleanup(db, userId);
    try {
      const { cycle, schedule, programExerciseId } = await seedCycleWithTodaySchedule(db, userId);
      await service.startSchedule(userId, schedule.id);
      const we = await db.workoutExercise.findFirstOrThrow({
        where: { programExerciseId },
        include: { workoutSets: true },
      });
      for (const set of we.workoutSets) await service.updateSet(set.id, userId, { weight: 20, reps: 5, completed: true });
      // asOf = 5 giờ trước nửa đêm UTC của nhãn hôm nay (≈ 02:00 giờ VN của ngày đó)
      const asOf = new Date(todayAsScheduleDate().getTime() - 5 * 3_600_000);
      const metrics = await engine.computeCycleMetrics({
        cycleId: cycle.id, userId, planId: null, goal: null,
        startDate: new Date(cycle.startDate.getTime() - 86_400_000), asOf, inBodyEntries: [],
      });
      assert.equal(metrics.adherenceRate, 1);
      const volume = metrics.weeklyVolumeByMuscleGroup.reduce((s, w) => s + w.totalVolumeKg, 0);
      assert.equal(volume, 2 * 20 * 5);
    } finally {
      await cleanup(db, userId);
    }
  },
);

test(
  "thời lượng buổi qua đường lịch: lưu số phút thật client gửi; không có thì suy từ startedAt→completedAt (kẹp 600), ghi một lần",
  { skip },
  async () => {
    const { prisma: db, workoutService: service } = await loadModules();
    const userId = `post-wk-dur-it-${Date.now()}`;
    await cleanup(db, userId);
    try {
      // (1) client gửi số phút thật trên set đóng buổi
      const a = await seedCycleWithTodaySchedule(db, userId);
      await service.startSchedule(userId, a.schedule.id);
      const we = await db.workoutExercise.findFirstOrThrow({ where: { programExerciseId: a.programExerciseId }, include: { workoutSets: { orderBy: { setNumber: "asc" } } } });
      await service.updateSet(we.workoutSets[0].id, userId, { weight: 50, reps: 8, completed: true, sessionDurationMinutes: 5 } as any);
      let w = await db.workout.findUniqueOrThrow({ where: { id: we.workoutId } });
      assert.equal(w.duration, null, "buổi chưa xong thì chưa ghi thời lượng");
      await service.updateSet(we.workoutSets[1].id, userId, { weight: 50, reps: 8, completed: true, sessionDurationMinutes: 42 } as any);
      w = await db.workout.findUniqueOrThrow({ where: { id: we.workoutId } });
      assert.equal(w.duration, 42);
      const sch = await db.workoutSchedule.findUniqueOrThrow({ where: { id: a.schedule.id } });
      assert.equal(sch.durationSeconds, 42 * 60);
      // ghi một lần: mở lại hoàn thành lại với số khác không đè
      await service.updateSet(we.workoutSets[1].id, userId, { completed: false } as any);
      await service.updateSet(we.workoutSets[1].id, userId, { completed: true, sessionDurationMinutes: 3 } as any);
      w = await db.workout.findUniqueOrThrow({ where: { id: we.workoutId } });
      assert.equal(w.duration, 42);
    } finally {
      await cleanup(db, userId);
    }

    // (2) không có số phút từ client: suy từ startedAt, kẹp tối đa 600
    const userB = `post-wk-dur2-it-${Date.now()}`;
    await cleanup(db, userB);
    try {
      const b = await seedCycleWithTodaySchedule(db, userB);
      await service.startSchedule(userB, b.schedule.id);
      await db.workoutSchedule.update({ where: { id: b.schedule.id }, data: { startedAt: new Date(Date.now() - 90 * 60_000) } });
      const done: any = await service.completeScheduleExercise(userB, b.schedule.id, b.programExerciseId, { weight: 40, reps: 8 });
      const w2 = await db.workout.findUniqueOrThrow({ where: { id: done.workoutId } });
      assert.ok(w2.duration != null && w2.duration >= 90 && w2.duration <= 91, `duration suy ra = ${w2.duration}`);

      const userC = `post-wk-dur3-it-${Date.now()}`;
      await cleanup(db, userC);
      try {
        const c = await seedCycleWithTodaySchedule(db, userC);
        await service.startSchedule(userC, c.schedule.id);
        await db.workoutSchedule.update({ where: { id: c.schedule.id }, data: { startedAt: new Date(Date.now() - 20 * 3_600_000) } });
        const doneC: any = await service.completeScheduleExercise(userC, c.schedule.id, c.programExerciseId, { weight: 40, reps: 8 });
        const w3 = await db.workout.findUniqueOrThrow({ where: { id: doneC.workoutId } });
        assert.equal(w3.duration, 600);
      } finally {
        await cleanup(db, userC);
      }
    } finally {
      await cleanup(db, userB);
    }
  },
);

test(
  "bài tự trọng: volume kg×reps vẫn 0, nhưng tổng reps được báo riêng ở màn kết thúc và theo tuần của cycle",
  { skip },
  async () => {
    const { prisma: db, workoutService: service, metricsEngine: engine } = await loadModules();
    const userId = `post-wk-bw-it-${Date.now()}`;
    await cleanup(db, userId);
    try {
      const { cycle, schedule, programExerciseId } = await seedCycleWithTodaySchedule(db, userId);
      await service.startSchedule(userId, schedule.id);
      const we = await db.workoutExercise.findFirstOrThrow({ where: { programExerciseId }, include: { workoutSets: { orderBy: { setNumber: "asc" } } } });
      // set tự trọng: không tạ ngoài (weight null), 12 + 10 reps
      await db.workoutSet.update({ where: { id: we.workoutSets[0].id }, data: { weight: null } });
      await db.workoutSet.update({ where: { id: we.workoutSets[1].id }, data: { weight: null } });
      await service.updateSet(we.workoutSets[0].id, userId, { reps: 12, completed: true });
      const last: any = await service.updateSet(we.workoutSets[1].id, userId, { reps: 10, completed: true });
      const summary: any = await service.getSessionSummary(userId, last.progress.workoutId);
      assert.equal(summary.totalVolumeKg, 0);
      assert.equal(summary.bodyweightReps, 22);
      const metrics = await engine.computeCycleMetrics({
        cycleId: cycle.id, userId, planId: null, goal: null,
        startDate: cycle.startDate, asOf: new Date(), inBodyEntries: [],
      });
      assert.equal(metrics.weeklyVolumeByMuscleGroup.reduce((s, w) => s + w.totalVolumeKg, 0), 0);
      assert.deepEqual(metrics.weeklyBodyweightReps, [{ week: 0, totalReps: 22 }]);
    } finally {
      await cleanup(db, userId);
    }
  },
);
