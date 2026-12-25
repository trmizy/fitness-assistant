/**
 * Gymini AI plans — pricing invariants and the allowance logic, with an in-memory store (no DB, no network).
 * Run: npx tsx --test src/__tests__/ai-plans-quota.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import { AI_PLANS, PAID_TIERS, canPurchase, planEconomics, publicCatalogue, unitCostVnd } from "../subscription/ai-plans";
import {
  allowanceFor,
  consumeQuota,
  nextVnMidnight,
  quotaMode,
  release,
  usageSummary,
  vnDayKey,
  type ActiveOrder,
  type UsageStore,
} from "../subscription/ai-quota";

function memoryStore(): UsageStore & { counts: Map<string, number> } {
  const counts = new Map<string, number>();
  const k = (u: string, b: string) => `${u}|${b}`;
  return {
    counts,
    async tryIncrement(u, b, limit) {
      const n = counts.get(k(u, b)) ?? 0;
      if (n >= limit) return null;
      counts.set(k(u, b), n + 1);
      return n + 1;
    },
    async increment(u, b) {
      const n = (counts.get(k(u, b)) ?? 0) + 1;
      counts.set(k(u, b), n);
      return n;
    },
    async decrement(u, b) {
      counts.set(k(u, b), Math.max(0, (counts.get(k(u, b)) ?? 0) - 1));
    },
    async read(u, buckets) {
      return Object.fromEntries(buckets.map((b) => [b, counts.get(k(u, b)) ?? 0]));
    },
  };
}

const NOW = new Date("2026-12-25T10:00:00Z"); // 17:00 in Vietnam
const vipOrder: ActiveOrder = {
  id: "order-vip",
  tier: "VIP",
  chatPerDay: 3,
  chatPerPeriod: 5,
  heavyPerPeriod: 2,
  periodStart: new Date("2026-12-20T00:00:00Z"),
  periodEnd: new Date("2027-01-19T00:00:00Z"),
};

test("every paid plan stays profitable even when the whole allowance is used", () => {
  for (const tier of PAID_TIERS) {
    const e = planEconomics(tier);
    assert.ok(e.worstCaseMarginVnd > 0, `${tier} loses money at full use: ${JSON.stringify(e)}`);
    // and leaves a real cushion for an underestimated token count (>= 15% of net revenue)
    assert.ok(e.worstCaseMarginVnd / e.netRevenueVnd >= 0.15, `${tier} margin too thin: ${JSON.stringify(e)}`);
  }
});

test("unit costs follow the Nova Pro list price with the safety margin", () => {
  assert.equal(unitCostVnd("chat"), 173);
  assert.equal(unitCostVnd("heavy"), 560);
});

test("PT Pro is for trainers only; VIP for anyone", () => {
  assert.equal(canPurchase("PT_PRO", "PT"), true);
  assert.equal(canPurchase("PT_PRO", "pt"), true);
  assert.equal(canPurchase("PT_PRO", "CLIENT"), false);
  assert.equal(canPurchase("PT_PRO", undefined), false);
  assert.equal(canPurchase("VIP", "CLIENT"), true);
  const cat = publicCatalogue("CLIENT");
  assert.equal(cat.find((p) => p.tier === "PT_PRO")!.purchasable, false);
  assert.equal(cat.find((p) => p.tier === "FREE")!.purchasable, false);
});

test("the plans are ordered: higher price, larger allowance", () => {
  const [f, v, p] = [AI_PLANS.FREE, AI_PLANS.VIP, AI_PLANS.PT_PRO];
  assert.ok(f.priceVnd < v.priceVnd && v.priceVnd < p.priceVnd);
  assert.ok(f.chatPerPeriod < v.chatPerPeriod && v.chatPerPeriod < p.chatPerPeriod);
  assert.ok(f.heavyPerPeriod < v.heavyPerPeriod && v.heavyPerPeriod < p.heavyPerPeriod);
});

test("mode defaults to off; only shadow/enforce switch it on", () => {
  assert.equal(quotaMode({}), "off");
  assert.equal(quotaMode({ AI_QUOTA_MODE: "ENFORCE" }), "enforce");
  assert.equal(quotaMode({ AI_QUOTA_MODE: "shadow" }), "shadow");
  assert.equal(quotaMode({ AI_QUOTA_MODE: "yes" }), "off");
});

test("off mode reads and writes nothing", async () => {
  const store = memoryStore();
  let looked = false;
  const r = await consumeQuota(
    { store, mode: "off", entitlements: { activeOrder: async () => ((looked = true), null) } },
    { userId: "u1", kind: "chat" },
  );
  assert.deepEqual(r, { allowed: true, consumed: [] });
  assert.equal(looked, false);
  assert.equal(store.counts.size, 0);
});

test("Vietnam calendar: day key and reset at local midnight", () => {
  assert.equal(vnDayKey(new Date("2026-12-25T16:59:00Z")), "2026-12-25");
  assert.equal(vnDayKey(new Date("2026-12-25T17:00:00Z")), "2026-12-26");
  assert.equal(nextVnMidnight(NOW).toISOString(), "2026-12-25T17:00:00.000Z");
});

test("FREE uses calendar-month buckets; a paid order uses its own period bucket", () => {
  const free = allowanceFor("chat", null, NOW);
  assert.equal(free.periodBucket, "chat:free:2026-12");
  assert.equal(free.perDay, AI_PLANS.FREE.chatPerDay);
  assert.equal(free.periodResetsAt.toISOString(), "2026-12-31T17:00:00.000Z");
  const paid = allowanceFor("heavy", vipOrder, NOW);
  assert.equal(paid.periodBucket, "heavy:order:order-vip");
  assert.equal(paid.dayBucket, null);
  assert.equal(paid.periodResetsAt, vipOrder.periodEnd);
});

test("enforce: the daily cap refuses, and a refusal costs nothing", async () => {
  const store = memoryStore();
  const deps = { store, mode: "enforce" as const, now: () => NOW, entitlements: { activeOrder: async () => vipOrder } };
  for (let i = 0; i < 3; i++) assert.equal((await consumeQuota(deps, { userId: "u1", kind: "chat" })).allowed, true);
  const r = await consumeQuota(deps, { userId: "u1", kind: "chat" });
  assert.equal(r.allowed, false);
  if (!r.allowed) {
    assert.equal(r.denial.scope, "day");
    assert.equal(r.denial.limit, 3);
    assert.equal(r.denial.tier, "VIP");
  }
  assert.equal(store.counts.get("u1|chat:order:order-vip"), 3);
});

test("enforce: the period cap refuses and gives the day unit back", async () => {
  const store = memoryStore();
  store.counts.set("u1|chat:order:order-vip", 5);
  const deps = { store, mode: "enforce" as const, now: () => NOW, entitlements: { activeOrder: async () => vipOrder } };
  const r = await consumeQuota(deps, { userId: "u1", kind: "chat" });
  assert.equal(r.allowed, false);
  if (!r.allowed) assert.equal(r.denial.scope, "period");
  assert.equal(store.counts.get("u1|chat:day:2026-12-25"), 0);
});

test("enforce: release gives units back after a failed request", async () => {
  const store = memoryStore();
  const deps = { store, mode: "enforce" as const, now: () => NOW, entitlements: { activeOrder: async () => vipOrder } };
  const r = await consumeQuota(deps, { userId: "u1", kind: "heavy" });
  assert.equal(r.allowed, true);
  if (r.allowed) await release(deps, "u1", r.consumed);
  assert.equal(store.counts.get("u1|heavy:order:order-vip"), 0);
});

test("admins are never metered", async () => {
  const store = memoryStore();
  const r = await consumeQuota(
    { store, mode: "enforce", entitlements: { activeOrder: async () => null } },
    { userId: "admin", role: "ADMIN", kind: "heavy" },
  );
  assert.deepEqual(r, { allowed: true, consumed: [] });
});

test("shadow counts and reports, but never refuses", async () => {
  const store = memoryStore();
  store.counts.set("u1|heavy:free:2026-12", AI_PLANS.FREE.heavyPerPeriod);
  const r = await consumeQuota(
    { store, mode: "shadow", now: () => NOW, entitlements: { activeOrder: async () => null } },
    { userId: "u1", kind: "heavy" },
  );
  assert.equal(r.allowed, true);
  if (r.allowed) assert.equal(r.shadowDenial?.scope, "period");
  assert.equal(store.counts.get("u1|heavy:free:2026-12"), AI_PLANS.FREE.heavyPerPeriod + 1);
});

test("usage summary reflects what was taken", async () => {
  const store = memoryStore();
  const deps = { store, mode: "enforce" as const, now: () => NOW, entitlements: { activeOrder: async () => vipOrder } };
  await consumeQuota(deps, { userId: "u1", kind: "chat" });
  await consumeQuota(deps, { userId: "u1", kind: "heavy" });
  const s = await usageSummary(deps, "u1");
  assert.equal(s.tier, "VIP");
  assert.deepEqual(
    [s.chat.usedToday, s.chat.usedInPeriod, s.chat.perPeriod, s.heavy.usedInPeriod, s.heavy.perPeriod],
    [1, 1, 5, 1, 2],
  );
});
