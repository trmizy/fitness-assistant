import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

/**
 * QA 2026-12-22 (bộ chọn bài tập): "squat" ra "Ankle Circles", "bench" ra "Curl", mỗi bài hiện 2 lần.
 * Evidence label: BACKEND INTEGRATION on an isolated *_test Postgres (skipped, not failed, without one).
 * Chèn các dòng riêng (tiền tố ngẫu nhiên) rồi xóa; không đụng dòng catalog có sẵn.
 */
const url = process.env.FITNESS_DATABASE_URL || process.env.DATABASE_URL || "";
const canUseIntegrationDb = /(_test|postgres-test)/i.test(url);
if (process.env.FITNESS_DATABASE_URL) process.env.DATABASE_URL = process.env.FITNESS_DATABASE_URL;
process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.FITNESS_DISABLE_REDIS = process.env.FITNESS_DISABLE_REDIS || "true";
const skipOpts = { skip: canUseIntegrationDb ? false : "Requires a *_test database.", timeout: 60_000 };

const TAG = `qz${randomUUID().slice(0, 6)}`; // unique word so the search is isolated from the seeded catalog
let prisma: (typeof import("../repositories/prisma"))["prisma"];
let svc: (typeof import("../services/exercise.service"))["exerciseService"];
const created: string[] = [];

async function add(exerciseName: string, extra: Record<string, unknown> = {}) {
  const row = await prisma.exercise.create({
    data: {
      exerciseName, bodyPart: "LOWER_BODY", typeOfEquipment: "BODYWEIGHT", typeOfActivity: "STRENGTH", type: "PUSH",
      muscleGroupsActivated: ["quadriceps"], instructions: "Stand tall.", status: "PUBLISHED", source: "SYSTEM", ...extra,
    } as any,
  });
  created.push(row.id);
  return row;
}

test.before(async () => {
  if (!canUseIntegrationDb) return;
  prisma = (await import("../repositories/prisma")).prisma;
  svc = (await import("../services/exercise.service")).exerciseService;
  await add("Ankle Circles Drill", { instructions: `Do a ${TAG} between sets.` });          // instructions-only hit
  await add("Seated Curl Drill", { instructions: `Sit on a ${TAG}.` });                              // instructions-only hit
  await add(`Barbell ${TAG}`);
  await add(`${TAG}`);
  await add(`${TAG} Jump`);
  await add(`Goblet ${TAG}`, { typeOfEquipment: "KETTLEBELL" });
  await add(`Goblet ${TAG}`, { typeOfEquipment: "DUMBBELLS" });
  await add(`Goblet ${TAG}`, { typeOfEquipment: "DUMBBELLS" });                                // true duplicate: same name + same equipment
});
test.after(async () => {
  if (!canUseIntegrationDb) return;
  await prisma.exercise.deleteMany({ where: { id: { in: created } } });
  await prisma.$disconnect();
});

test("SEARCH-01: name hits rank exact > prefix > word-prefix; instructions-only rows (the 'squat -> Ankle Circles', 'bench -> Curl' bug) are not returned when name hits exist", skipOpts, async () => {
  const res = await svc.listExercises({ search: TAG, limit: 50 });
  const names = res.data.exercises.map((e: any) => e.exerciseName);
  assert.deepEqual(names, [TAG, `${TAG} Jump`, `Barbell ${TAG}`, `Goblet ${TAG}`, `Goblet ${TAG}`], "Goblet appears once per equipment variant");
});

test("SEARCH-02: with no name hit at all, an instructions match is still returned (nothing better exists)", skipOpts, async () => {
  const only = `zy${randomUUID().slice(0, 6)}`;
  const c = await add("Another Walk", { instructions: `use ${only}` });
  const res = await svc.listExercises({ search: only, limit: 50 });
  assert.deepEqual(res.data.exercises.map((e: any) => e.id), [c.id]);
});

test("SEARCH-03: same name + same equipment appears once; same name + different equipment stays separate; no catalog row is deleted", skipOpts, async () => {
  const res = await svc.listExercises({ search: `Goblet ${TAG}`, limit: 50 });
  const goblets = res.data.exercises.filter((e: any) => e.exerciseName === `Goblet ${TAG}`);
  assert.deepEqual(goblets.map((e: any) => e.typeOfEquipment).sort(), ["DUMBBELLS", "KETTLEBELL"]);
  assert.equal(res.data.pagination.total, res.data.exercises.length);
  assert.equal(await prisma.exercise.count({ where: { exerciseName: `Goblet ${TAG}` } }), 3, "all catalog rows still exist");
});

test("SEARCH-04: browse without search also lists each name once; ids lookup still returns exactly the requested rows", skipOpts, async () => {
  const browse = await svc.listExercises({ limit: 100, page: 1 });
  const keys = browse.data.exercises.map((e: any) => `${e.exerciseName.toLowerCase()}|${e.typeOfEquipment}`);
  assert.equal(new Set(keys).size, keys.length);
  const dupIds = (await prisma.exercise.findMany({ where: { exerciseName: `Goblet ${TAG}` }, select: { id: true } })).map((r) => r.id);
  const byIds = await svc.listExercises({ ids: dupIds.join(",") });
  assert.equal(byIds.data.exercises.length, dupIds.length, "id resolution is untouched");
});
