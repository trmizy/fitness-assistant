/**
 * AWS DEV 2026-12-06: a NUTRITION_LOG_MEAL proposal for the wrong food could not be dismissed (400 "Action cannot be
 * dismissed"); it stayed confirmable until it expired. Dismiss must cancel it for real, and confirm must then refuse it.
 * BACKEND INTEGRATION on the isolated ai test DB; the fitness log write is stubbed and counted.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const dbUrl = process.env.DATABASE_URL ?? "";
const canUseDb = /localhost:55433\/[a-z_]*_test(\?|$)/.test(dbUrl);
const dbOpts = { skip: canUseDb ? false : "Requires DATABASE_URL on the isolated ai test DB (localhost:55433/*_test).", timeout: 60_000 };

test("a meal-log proposal can be dismissed; it is CANCELLED and can no longer be confirmed or logged", dbOpts, async () => {
  const { prisma } = await import("../repositories/conversation.repository");
  const { fitnessAgent, fitnessAgentDeps } = await import("../services/fitness-agent.service");
  const tools = fitnessAgentDeps.tools as any;
  const saved = { log: tools.createNutritionLog };
  let logWrites = 0;
  tools.createNutritionLog = async () => { logWrites++; return { id: "log-1" }; };
  const userId = `mld-${randomUUID()}`;
  const session = await prisma.chatSession.create({ data: { userId, title: "meal log dismiss" } });
  const identity = { userId } as any;
  try {
    const action = await prisma.fitnessAgentAction.create({
      data: {
        userId, sessionId: session.id, recommendationId: null, kind: "NUTRITION_LOG_MEAL", risk: "LOW",
        payload: { mealType: "lunch", foodName: "Bánh mì kẹp gà", calories: 226, protein: 12, carbs: 25, fats: 9 },
        expiresAt: new Date(Date.now() + 15 * 60000),
      },
    });
    const res: any = await fitnessAgent.dismissDraft(identity, action.id);
    assert.match(res.message, /không ghi bữa ăn này/);
    assert.equal((await prisma.fitnessAgentAction.findUniqueOrThrow({ where: { id: action.id } })).status, "CANCELLED");
    await assert.rejects(() => fitnessAgent.execute(identity, action.id, true), /CANCELLED/);
    assert.equal(logWrites, 0, "a dismissed meal-log proposal never writes a nutrition log");
    const again: any = await fitnessAgent.dismissDraft(identity, action.id);
    assert.match(again.message, /Đã bỏ qua/, "dismissing twice is idempotent");
  } finally {
    tools.createNutritionLog = saved.log;
    await prisma.fitnessAgentAction.deleteMany({ where: { userId } });
    await prisma.chatSession.deleteMany({ where: { userId } });
    await prisma.$disconnect();
  }
});

test("other single-step confirmations still cannot be dismissed server-side (their card keeps the local 'Để sau')", dbOpts, async () => {
  const { prisma } = await import("../repositories/conversation.repository");
  const { fitnessAgent } = await import("../services/fitness-agent.service");
  const userId = `mld-${randomUUID()}`;
  const session = await prisma.chatSession.create({ data: { userId, title: "meal log dismiss 2" } });
  try {
    const action = await prisma.fitnessAgentAction.create({
      data: { userId, sessionId: session.id, recommendationId: null, kind: "CYCLE_CANCEL", risk: "HIGH", payload: {}, expiresAt: new Date(Date.now() + 15 * 60000) },
    });
    await assert.rejects(() => fitnessAgent.dismissDraft({ userId } as any, action.id), /cannot be dismissed/);
    assert.equal((await prisma.fitnessAgentAction.findUniqueOrThrow({ where: { id: action.id } })).status, "PENDING");
  } finally {
    await prisma.fitnessAgentAction.deleteMany({ where: { userId } });
    await prisma.chatSession.deleteMany({ where: { userId } });
    await prisma.$disconnect();
  }
});
