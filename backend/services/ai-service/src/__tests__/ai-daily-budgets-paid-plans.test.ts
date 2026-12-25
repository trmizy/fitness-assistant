/**
 * TEST FIXTURE — paid AI plans raise the per-user DAILY rate-limit ceilings (middleware/ai-rate-limiters.ts,
 * PAID_DAILY_RATE_CAPS in subscription/ai-plans.ts). FREE keeps the env defaults; VIP / PT Pro get at least
 * what the plan sells; the app-wide daily cap still applies to everyone; a failed plan lookup falls back to
 * FREE caps. Env is set before the module loads; in-memory limiter.
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.RATE_LIMIT_PROVIDER = "memory";
process.env.AI_ASK_RATE_LIMIT_MAX = "100000";
process.env.AI_EXPENSIVE_RATE_LIMIT_MAX = "100000";
process.env.AI_INTERNAL_RATE_LIMIT_MAX = "100000";
process.env.AI_ASK_DAILY_MAX = "30";
process.env.AI_EXPENSIVE_DAILY_MAX = "10";
process.env.AI_INTERNAL_DAILY_MAX = "40";
process.env.AI_GLOBAL_DAILY_MAX = "100000";

async function load() {
  const m = await import("../middleware/ai-rate-limiters");
  const { resetRateLimiterCache } = await import("../services/rate-limit/provider");
  const { RateLimitedError } = await import("../errors/api-error");
  const plans = await import("../subscription/ai-plans");
  return { m, resetRateLimiterCache, RateLimitedError, plans };
}

/** Calls consumeTier until it is refused; returns how many were allowed (stops at `limit`). */
async function allowedCount(fn: () => Promise<void>, RateLimitedError: new (...a: never[]) => Error, limit = 500) {
  for (let i = 0; i < limit; i++) {
    try {
      await fn();
    } catch (err) {
      if (err instanceof RateLimitedError) return i;
      throw err;
    }
  }
  return limit;
}

test("plan caps are at least what each plan sells and never below the FREE defaults", async () => {
  const { plans } = await load();
  for (const tier of plans.PAID_TIERS) {
    const caps = plans.PAID_DAILY_RATE_CAPS[tier];
    assert.ok(caps.ask >= plans.AI_PLANS[tier].chatPerDay, `${tier} ask cap covers chatPerDay`);
    assert.ok(caps.ask > 30 && caps.expensive > 10 && caps.internal > 40, `${tier} raises every FREE default`);
  }
  assert.ok(plans.PAID_DAILY_RATE_CAPS.PT_PRO.ask > plans.PAID_DAILY_RATE_CAPS.VIP.ask);
});

test("FREE keeps the defaults; VIP and PT Pro get the raised daily caps; lookup failure = FREE", async () => {
  const { m, resetRateLimiterCache, RateLimitedError, plans } = await load();
  resetRateLimiterCache();
  const tierOf: Record<string, "VIP" | "PT_PRO" | "BOOM" | undefined> = { vip: "VIP", pro: "PT_PRO", boom: "BOOM" };
  m.__setPaidPlanLookupForTests(async (userId) => {
    const t = tierOf[userId.split("-")[0]];
    if (t === "BOOM") throw new Error("db down");
    return t ? { tier: t, chatPerDay: plans.AI_PLANS[t].chatPerDay } : null;
  });

  const ask = (u: string) => () => m.consumeTier(m.askTier, u);
  const heavy = (u: string) => () => m.consumeTier(m.expensiveTier, u);
  const internal = (u: string) => () => m.consumeTier(m.internalTier, u);

  assert.equal(await allowedCount(ask("free-1"), RateLimitedError), 30);
  assert.equal(await allowedCount(heavy("free-1"), RateLimitedError), 10);
  assert.equal(await allowedCount(internal("free-1"), RateLimitedError), 40);

  assert.equal(await allowedCount(ask("vip-1"), RateLimitedError), 40);
  assert.equal(await allowedCount(heavy("vip-1"), RateLimitedError), 15);
  assert.equal(await allowedCount(internal("vip-1"), RateLimitedError), 60);

  assert.equal(await allowedCount(ask("pro-1"), RateLimitedError), 120);
  assert.equal(await allowedCount(heavy("pro-1"), RateLimitedError), 50);
  assert.equal(await allowedCount(internal("pro-1"), RateLimitedError), 160);

  assert.equal(await allowedCount(ask("boom-1"), RateLimitedError), 30, "lookup error -> FREE caps, not unlimited");

  // A plan bought with a bigger chatPerDay snapshot than today's cap gets the snapshot.
  m.__setPaidPlanLookupForTests(async () => ({ tier: "VIP", chatPerDay: 55 }));
  assert.equal(await allowedCount(ask("vip-legacy"), RateLimitedError), 55);
  m.__setPaidPlanLookupForTests(null);
});

test("the per-minute tier is never raised by a plan, only the daily one", async () => {
  const { m, plans } = await load();
  const plan = { tier: "PT_PRO" as const, chatPerDay: plans.AI_PLANS.PT_PRO.chatPerDay };
  assert.equal(m.effectiveDailyMax(m.askBudget, plan), m.askBudget.max);
  assert.equal(m.effectiveDailyMax(m.globalDailyBudget, plan), m.globalDailyBudget.max);
  assert.equal(m.effectiveDailyMax(m.askDailyBudget, null), 30);
  assert.equal(m.effectiveDailyMax(m.askDailyBudget, plan), 120);
});
