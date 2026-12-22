import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

/**
 * QA 2026-12-22 ("Lưu vào lịch tập"): chọn T2/T4/T6, bắt đầu Thứ 4 23/12, kế hoạch 4 tuần x 3 buổi -> hứa 12 buổi nhưng chỉ có 11 buổi nằm trong lịch / có buổi nằm trước ngày bắt đầu.
 * Evidence label: BACKEND INTEGRATION on an isolated *_test Postgres (skipped, not failed, without one).
 *
 * Hợp đồng được khóa ở đây: số WorkoutSchedule tạo ra == số buổi đã hứa (repeatWeeks x số buổi/tuần), không dòng nào trước startDate,
 * kể cả khi một ngày đã bị chiếm bởi buổi đã hoàn thành (@@unique([userId, date]) trước đây khiến buổi mới bị bỏ lặng lẽ).
 */
const url = process.env.FITNESS_DATABASE_URL || process.env.DATABASE_URL || "";
const canUseIntegrationDb = /(_test|postgres-test)/i.test(url);
if (process.env.FITNESS_DATABASE_URL) process.env.DATABASE_URL = process.env.FITNESS_DATABASE_URL;
process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.FITNESS_DISABLE_REDIS = process.env.FITNESS_DISABLE_REDIS || "true";
const skipOpts = { skip: canUseIntegrationDb ? false : "Requires FITNESS_DATABASE_URL or DATABASE_URL pointing at a test database.", timeout: 120_000 };

const RUN = randomUUID().slice(0, 8);
const USER = `save-sched-${RUN}`;
let prisma: (typeof import("../repositories/prisma"))["prisma"];
let ws: typeof import("../services/workout.service");
let ids: string[] = [];

const dayIds = (k: number, n = 3) => ids.slice(k * 4, k * 4 + n);
const plan = (sourcePlanId: string, extra: Record<string, unknown> = {}) => ({
  sourcePlanId, sourcePlanVersion: 1, sourcePlanName: "Kế hoạch tăng cơ", goal: "MUSCLE_GAIN", durationWeeks: 4, daysPerWeek: 3,
  weeklySchedule: [0, 1, 2].map((d) => ({ day: `Day ${d + 1}`, goal: `Buổi ${d + 1}`, cardio: "Khởi động", exercises: dayIds(d).map((id, i) => ({ exerciseId: id, order: i + 1, name: `X ${id.slice(0, 6)}`, sets: 3, reps: "10", restSeconds: 75, note: "ok" })) })),
  ...extra,
} as any);
const dateOnly = (d: Date) => d.toISOString().slice(0, 10);
const schedulesOf = async (planId: string) => (await prisma.workoutSchedule.findMany({ where: { userId: USER, sourcePlanId: planId }, orderBy: { date: "asc" } }));

test.before(async () => {
  if (!canUseIntegrationDb) return;
  prisma = (await import("../repositories/prisma")).prisma;
  ws = await import("../services/workout.service");
  ids = (await prisma.exercise.findMany({ where: { status: "PUBLISHED", movementPattern: { not: null } }, orderBy: { exerciseName: "asc" }, take: 40, select: { id: true } })).map((e: any) => e.id);
  assert.ok(ids.length >= 12, "needs the seeded exercise catalog");
});
test.after(async () => {
  if (!canUseIntegrationDb) return;
  await prisma.workout.deleteMany({ where: { userId: USER } });
  await prisma.workoutSchedule.deleteMany({ where: { userId: USER } });
  await prisma.workoutProgram.deleteMany({ where: { userId: USER } });
  if (ws.workoutQueue) await ws.workoutQueue.close();
  await prisma.$disconnect();
});

test("SAVE-01: T2/T4/T6 from Wed 2026-12-23, 4 weeks x 3 days -> exactly 12 schedules, none before the start date, Day order consistent", skipOpts, async () => {
  const planId = randomUUID();
  const r: any = await ws.workoutService.importAiPlanToSchedule(USER, plan(planId, { startDate: "2026-12-23", repeatWeeks: 4, selectedWeekdays: [1, 3, 5] }));
  assert.equal(r.requestedScheduleCount, 12);
  assert.equal(r.createdScheduleCount, 12, "what is promised == what is created");
  assert.equal(r.skippedDuplicateCount, 0);
  assert.equal(r.firstSessionDate, "2026-12-23");
  const rows = await schedulesOf(planId);
  assert.equal(rows.length, 12);
  for (const row of rows) assert.ok(dateOnly(row.date) >= "2026-12-23", `${dateOnly(row.date)} must not be before the start date`);
  assert.equal(new Set(rows.map((x) => dateOnly(x.date))).size, 12);
  assert.equal(r.lastSessionDate, dateOnly(rows[11].date));
  // Day 1 (T2) is always a Monday, Day 2 Wednesday, Day 3 Friday.
  const days = await prisma.workoutProgramDay.findMany({ where: { programId: r.createdProgramId }, orderBy: { dayNumber: "asc" } });
  const dow = new Map(days.map((d: any, i: number) => [d.id, [1, 3, 5][i]]));
  for (const row of rows) assert.equal(row.date.getUTCDay(), dow.get(row.programDayId!));
});

test("SAVE-02: an occupied date (completed session kept by replace) shifts the new session instead of silently dropping it; 12 are still created", skipOpts, async () => {
  const planId = randomUUID();
  const first: any = await ws.workoutService.importAiPlanToSchedule(USER, plan(planId, { startDate: "2026-12-23", repeatWeeks: 4, selectedWeekdays: [1, 3, 5] }));
  const firstRows = await schedulesOf(planId);
  // Mark the 2026-12-25 session as having a finished workout (such rows survive "replace").
  const target = firstRows.find((x) => dateOnly(x.date) === "2026-12-25")!;
  const workout = await prisma.workout.create({ data: { userId: USER, name: "Done", date: target.date } as any });
  await prisma.workoutSchedule.update({ where: { id: target.id }, data: { workoutId: workout.id, status: "COMPLETED" } as any });

  const again: any = await ws.workoutService.importAiPlanToSchedule(USER, plan(planId, { startDate: "2026-12-23", repeatWeeks: 4, selectedWeekdays: [1, 3, 5] }));
  assert.equal(again.createdProgramId, first.createdProgramId);
  assert.equal(again.requestedScheduleCount, 12);
  assert.equal(again.createdScheduleCount, 12, "the occupied 25/12 slot is shifted, not dropped");
  assert.equal(again.skippedDuplicateCount, 0);
  const rows = await schedulesOf(planId);
  assert.equal(rows.length, 13, "12 new + the kept completed one");
  assert.equal(new Set(rows.map((x) => dateOnly(x.date))).size, 13);
});

test("SAVE-03: no selectedWeekdays -> consecutive days from the start date, count == repeatWeeks x days, none before start", skipOpts, async () => {
  const planId = randomUUID();
  const r: any = await ws.workoutService.importAiPlanToSchedule(USER, plan(planId, { startDate: "2027-02-03", repeatWeeks: 2 }));
  assert.equal(r.requestedScheduleCount, 6);
  assert.equal(r.createdScheduleCount, 6);
  const rows = await schedulesOf(planId);
  assert.equal(dateOnly(rows[0].date), "2027-02-03");
  for (const row of rows) assert.ok(dateOnly(row.date) >= "2027-02-03");
});
