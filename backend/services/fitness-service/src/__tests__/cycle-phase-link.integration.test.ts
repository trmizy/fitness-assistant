import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

/**
 * A cycle started OUTSIDE the roadmap's own paths joins the active roadmap phase (BACKEND INTEGRATION, isolated *_test DB).
 *
 * Real case (AWS DEV, 2026-11-19): right after cycle 1 of the active phase was ANALYZED, a second ACTIVE cycle was
 * created through the generic POST /training-cycles with roadmap_phase_id NULL. From then on every AI-plan save failed:
 * workout.service refuses to schedule into an ACTIVE cycle that is not in the active phase (409), which ai-service
 * turned into a 500. Fixed by startCycleInActivePhase (generic route + nutrition bootstrap) and startDraftCycle linking.
 *
 *   FITNESS_DATABASE_URL="postgresql://…/gymcoach_fitness_test" FITNESS_DISABLE_REDIS=true \
 *     npx tsx --test src/__tests__/cycle-phase-link.integration.test.ts
 */

const fitnessDatabaseUrl = process.env.FITNESS_DATABASE_URL || process.env.DATABASE_URL || "";
const canUseIntegrationDb = /(_test|postgres-test)/i.test(fitnessDatabaseUrl);
if (process.env.FITNESS_DATABASE_URL) process.env.DATABASE_URL = process.env.FITNESS_DATABASE_URL;
process.env.FITNESS_DISABLE_REDIS = process.env.FITNESS_DISABLE_REDIS || "true";
const opts = { timeout: 60_000, skip: canUseIntegrationDb ? false : "Set FITNESS_DATABASE_URL to a *_test database to run this integration test" };

type Prisma = (typeof import("../repositories/prisma"))["prisma"];
let prisma: Prisma;
let roadmaps: (typeof import("../services/fitness-roadmap.service"))["fitnessRoadmapService"];
let cycles: (typeof import("../services/training-cycle.service"))["trainingCycleService"];
let queue: (typeof import("../services/workout.service"))["workoutQueue"] | undefined;

test.before(async () => {
  if (!canUseIntegrationDb) return;
  prisma = (await import("../repositories/prisma")).prisma;
  roadmaps = (await import("../services/fitness-roadmap.service")).fitnessRoadmapService;
  cycles = (await import("../services/training-cycle.service")).trainingCycleService;
  queue = (await import("../services/workout.service")).workoutQueue;
});
test.after(async () => {
  if (queue) await queue.close();
  if (prisma) await prisma.$disconnect();
});

async function cleanup(userId: string) {
  await prisma.recommendationAudit.deleteMany({ where: { userId } }).catch(() => {});
  await prisma.cycleAssessment.deleteMany({ where: { cycle: { userId } } }).catch(() => {});
  await prisma.workoutSchedule.deleteMany({ where: { userId } });
  await prisma.trainingCycle.deleteMany({ where: { userId } });
  await prisma.fitnessRoadmap.deleteMany({ where: { userId } }).catch(() => {});
}

/** An ACTIVE roadmap whose phase-1 cycle has just been ANALYZED, the exact state the AWS account was in. */
async function roadmapWithAnalyzedFirstCycle(userId: string) {
  const created = await roadmaps.createDraftRoadmap(userId, {
    name: "link fixture", goalType: "MUSCLE_GAIN", plannedStartAt: "2026-10-18", plannedEndAt: "2027-01-18",
    phases: [{ phaseIndex: 1, name: "Giai đoạn khởi đầu", phaseType: "LEAN_GAIN", plannedStartAt: "2026-10-18", plannedEndAt: "2026-11-29", objective: { maxCycles: 3 } }],
  });
  const activated = await roadmaps.activateRoadmap(userId, created.roadmap.id);
  await prisma.trainingCycle.update({ where: { id: activated.activeCycle!.id }, data: { status: "ANALYZED" } });
  return { phaseId: activated.activePhase!.id };
}

test("generic start (POST /training-cycles path) after the phase cycle was ANALYZED: the new ACTIVE cycle joins the phase as #2", opts, async () => {
  const userId = `link-gen-${randomUUID()}`;
  try {
    const { phaseId } = await roadmapWithAnalyzedFirstCycle(userId);
    const cycle = await cycles.startCycleInActivePhase(userId, null, "2026-11-19", 30, {});
    assert.equal(cycle.status, "ACTIVE");
    assert.equal(cycle.roadmapPhaseId, phaseId, "the cycle belongs to the active phase (was NULL before the fix)");
    assert.equal(cycle.sequenceInPhase, 2);
    const stored = await prisma.trainingCycle.findUniqueOrThrow({ where: { id: cycle.id } });
    assert.equal(stored.roadmapPhaseId, phaseId, "persisted, not only returned");
    assert.deepEqual(stored.configuration, { roadmapPhaseType: "LEAN_GAIN", roadmapPhaseId: phaseId });
  } finally { await cleanup(userId); }
});

test("DRAFT activated while a roadmap runs: startDraftCycle joins the active phase", opts, async () => {
  const userId = `link-draft-${randomUUID()}`;
  try {
    const { phaseId } = await roadmapWithAnalyzedFirstCycle(userId);
    const draft = await cycles.startCycleInActivePhase(userId, null, "2026-11-19", 30, { status: "DRAFT", name: "Nháp" });
    assert.equal(draft.roadmapPhaseId ?? null, null, "a DRAFT is not linked yet (it is not ACTIVE)");
    const started = await cycles.startDraftCycle(draft.id, userId);
    assert.equal(started.status, "ACTIVE");
    assert.equal(started.roadmapPhaseId, phaseId);
    assert.equal(started.sequenceInPhase, 2);
  } finally { await cleanup(userId); }
});

test("no roadmap: the generic start behaves exactly as before (no phase, no sequence, caller configuration untouched)", opts, async () => {
  const userId = `link-none-${randomUUID()}`;
  try {
    const cycle = await cycles.startCycleInActivePhase(userId, null, "2026-11-19", 30, { name: "Tự do", configuration: { note: "x" } as any });
    assert.equal(cycle.roadmapPhaseId ?? null, null);
    assert.equal(cycle.sequenceInPhase ?? null, null);
    assert.deepEqual((await prisma.trainingCycle.findUniqueOrThrow({ where: { id: cycle.id } })).configuration, { note: "x" });
  } finally { await cleanup(userId); }
});
