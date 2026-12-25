/**
 * Daily AI budgets: per-user daily maxima and the app-wide daily cap that every billable model
 * route shares (middleware/ai-rate-limiters.ts). The maxima are read from env when the module
 * loads, so env is set first and the module is imported dynamically; one ordered scenario then
 * walks through the cases against the in-memory limiter.
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.RATE_LIMIT_PROVIDER = "memory";
process.env.AI_ASK_RATE_LIMIT_MAX = "100";
process.env.AI_ASK_DAILY_MAX = "2";
process.env.AI_EXPENSIVE_DAILY_MAX = "100";
process.env.AI_INTERNAL_DAILY_MAX = "100";
process.env.AI_GLOBAL_DAILY_MAX = "6";

test("per-user daily maxima and the app-wide daily cap", async () => {
  const m = await import("../middleware/ai-rate-limiters");
  const { resetRateLimiterCache } = await import("../services/rate-limit/provider");
  const { RateLimitedError, ApiError } = await import("../errors/api-error");
  resetRateLimiterCache();
  m.__setPaidPlanLookupForTests(async () => null); // everyone FREE here; plan caps: ai-daily-budgets-paid-plans.test.ts

  // One user is stopped by their own daily maximum (global: 2 used).
  await m.consumeTier(m.askTier, "u1");
  await m.consumeTier(m.askTier, "u1");
  await assert.rejects(m.consumeTier(m.askTier, "u1"), RateLimitedError);

  // No identity: 401, never counted.
  await assert.rejects(m.consumeTier(m.askTier, undefined), (e: unknown) => e instanceof ApiError && e.statusCode === 401);

  // The refused calls above did not use global slots: these three take it to 5.
  await m.consumeTier(m.expensiveTier, "u2");
  await m.consumeTier(m.internalTier, "u3");
  await m.consumeTier(m.askTier, "u4");

  // Middleware: the 6th call passes, the 7th hits the app-wide cap for a brand-new user.
  const headers: Record<string, string> = {};
  const res = { setHeader: (k: string, v: string) => { headers[k] = v; } } as never;
  const calls: unknown[] = [];
  const next = (err?: unknown) => { calls.push(err); };
  await m.askRateLimiter({ context: { userId: "u5" } } as never, res, next);
  assert.equal(calls.at(-1), undefined);
  await m.askRateLimiter({ context: { userId: "u6" } } as never, res, next);
  assert.ok(calls.at(-1) instanceof RateLimitedError);
  assert.ok(Number(headers["Retry-After"]) > 0);

  // Generation admission shares the same tiers and cap.
  const { admitBillableGeneration } = await import("../services/generation-admission");
  await assert.rejects(admitBillableGeneration("u7"), RateLimitedError);
});
