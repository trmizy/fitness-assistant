/**
 * PT search budget unit (AgentPreferences.budgetUnit): PACKAGE (default) filters on the whole package price, SESSION on price / sessionCount.
 * Evidence label: BACKEND INTEGRATION against an isolated `*_test` database (guardedTest skips anything else); no HTTP, no LLM.
 */
import { guardedTest as test } from "./test-db-guard";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { agenticFitnessService } from "../services/agentic-fitness.service";
import { prisma } from "../repositories/profile.repository";
import { makePackage, makePublicPt } from "./pt-listing.test-helpers";

const DAYS = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"] as const;

/** A PT matching ATHLETIC_PERFORMANCE (specialty STRENGTH) with a full-week availability and two OFFLINE packages:
 *  A = 4,000,000 / 8 sessions (500,000 per session), B = 900,000 / 1 session (900,000 per session). */
async function setup() {
  const pt = await makePublicPt({ serviceMode: "OFFLINE" });
  await prisma.pTAvailability.createMany({ data: DAYS.map((dayOfWeek) => ({ ptUserId: pt.userId, dayOfWeek, startTime: "06:00", endTime: "22:00" })) });
  const a = await makePackage(pt.userId, { name: "8 buổi", sessionCount: 8, price: 4_000_000, sessionMode: "OFFLINE" });
  const b = await makePackage(pt.userId, { name: "1 buổi", sessionCount: 1, price: 900_000, sessionMode: "OFFLINE" });
  const clientId = randomUUID();
  await prisma.userProfile.create({ data: { userId: clientId, goal: "ATHLETIC_PERFORMANCE", experienceLevel: "BEGINNER", age: 30, gender: "MALE", heightCm: 175, currentWeight: 80 } as any });
  return { pt, a, b, clientId };
}
async function cleanup(ids: { ptUserId: string; clientId: string }) {
  await prisma.pTServicePackage.deleteMany({ where: { ptUserId: ids.ptUserId } });
  await prisma.pTAvailability.deleteMany({ where: { ptUserId: ids.ptUserId } });
  await prisma.pTTrainingLocation.deleteMany({ where: { ptUserId: ids.ptUserId } });
  await prisma.pTApplication.deleteMany({ where: { userProfile: { userId: ids.ptUserId } } });
  await prisma.userProfile.deleteMany({ where: { userId: { in: [ids.ptUserId, ids.clientId] } } });
}

async function packagesOf(clientId: string, ptUserId: string, prefs: Record<string, unknown>): Promise<string[]> {
  const result = await agenticFitnessService.candidates(clientId, { goal: "ATHLETIC_PERFORMANCE", days: [1], sessionMinutes: 60, demo: false, ...prefs });
  return (result.candidates.find((c) => c.id === ptUserId)?.packages ?? []).map((p) => p.name).sort();
}

test("candidates(): budget unit PACKAGE (default / explicit) compares the whole package price; SESSION compares price per session", async () => {
  const { pt, clientId } = await setup();
  try {
    // 600,000: no WHOLE package is that cheap, but the 8-session package costs 500,000 per session
    assert.deepEqual(await packagesOf(clientId, pt.userId, { budgetVnd: 600_000 }), [], "default = whole package");
    assert.deepEqual(await packagesOf(clientId, pt.userId, { budgetVnd: 600_000, budgetUnit: "PACKAGE" }), []);
    assert.deepEqual(await packagesOf(clientId, pt.userId, { budgetVnd: 600_000, budgetUnit: "SESSION" }), ["8 buổi"]);
    // 1,000,000: whole-package -> only the 900,000 single session; per-session -> both (500,000 and 900,000 per session)
    assert.deepEqual(await packagesOf(clientId, pt.userId, { budgetVnd: 1_000_000 }), ["1 buổi"]);
    assert.deepEqual(await packagesOf(clientId, pt.userId, { budgetVnd: 1_000_000, budgetUnit: "SESSION" }), ["1 buổi", "8 buổi"]);
    // boundary is inclusive, one dong below excludes
    assert.deepEqual(await packagesOf(clientId, pt.userId, { budgetVnd: 500_000, budgetUnit: "SESSION" }), ["8 buổi"]);
    assert.deepEqual(await packagesOf(clientId, pt.userId, { budgetVnd: 499_999, budgetUnit: "SESSION" }), []);
    // no budget: unit is irrelevant, nothing is filtered
    assert.deepEqual(await packagesOf(clientId, pt.userId, { budgetUnit: "SESSION" }), ["1 buổi", "8 buổi"]);
  } finally { await cleanup({ ptUserId: pt.userId, clientId }); }
});

test("candidates(): the profile budget (ptBudgetVnd) is NEVER applied — only the budget in the request filters (absent = no cap)", async () => {
  const { pt, clientId } = await setup();
  try {
    await prisma.userProfile.update({ where: { userId: clientId }, data: { ptBudgetVnd: 600_000 } });
    assert.deepEqual(await packagesOf(clientId, pt.userId, {}), ["1 buổi", "8 buổi"], "profile 600,000 ignored: nothing filtered");
    assert.deepEqual(await packagesOf(clientId, pt.userId, { budgetUnit: "SESSION" }), ["1 buổi", "8 buổi"]);
    assert.deepEqual(await packagesOf(clientId, pt.userId, { budgetVnd: 600_000, budgetUnit: "SESSION" }), ["8 buổi"], "a stated budget still filters");
    assert.deepEqual(await packagesOf(clientId, pt.userId, { budgetVnd: 600_000 }), [], "stated whole-package budget filters too");
  } finally { await cleanup({ ptUserId: pt.userId, clientId }); }
});

test("candidates(): budgetUnit is validated (strict schema rejects unknown units)", async () => {
  const clientId = randomUUID();
  await prisma.userProfile.create({ data: { userId: clientId, goal: "ATHLETIC_PERFORMANCE" } as any });
  try {
    await assert.rejects(() => agenticFitnessService.candidates(clientId, { goal: "ATHLETIC_PERFORMANCE", days: [1], sessionMinutes: 60, budgetVnd: 1, budgetUnit: "WEEK", demo: false }));
  } finally { await prisma.userProfile.deleteMany({ where: { userId: clientId } }); }
});
