/**
 * Gymini AI plans — ai-service half of the purchase: order creation, activate-after-payment verification,
 * renewal stacking, idempotency, the 409 NOT_ACTIVATABLE answer, and the real Postgres quota counter.
 * payment-service is replaced through aiSubscriptionDeps (no gateway, no network).
 *
 * BACKEND INTEGRATION against the isolated ai test DB (skipped otherwise). Run (from backend/services/ai-service):
 *   DATABASE_URL="postgresql://gymcoach_test:gymcoach_test_password@localhost:55433/gymcoach_ai_test?schema=public" \
 *   FITNESS_DISABLE_REDIS=true INTERNAL_SERVICE_SECRET=ai-sub-test-secret npx tsx --test src/__tests__/ai-subscription-activation.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";

const dbName = (() => {
  try {
    return decodeURIComponent(new URL(process.env.DATABASE_URL ?? "").pathname.replace(/^\/+/, ""));
  } catch {
    return "";
  }
})();
const skipOpts = { skip: /_test$/.test(dbName) ? false : `Refusing to touch a database not ending in _test (got "${dbName || "<unset>"}")` };

process.env.INTERNAL_SERVICE_SECRET ||= "ai-sub-test-secret";
const SECRET = process.env.INTERNAL_SERVICE_SECRET;
const DAY = 24 * 60 * 60 * 1000;

type Mods = {
  prisma: (typeof import("../repositories/conversation.repository"))["prisma"];
  svc: (typeof import("../subscription/ai-subscription.service"))["aiSubscriptionService"];
  deps: (typeof import("../subscription/ai-subscription.service"))["aiSubscriptionDeps"];
  store: (typeof import("../subscription/ai-subscription.service"))["prismaUsageStore"];
};
let mods: Mods | undefined;
let server: http.Server | undefined;
let baseUrl = "";
const txns = new Map<string, any>();

async function load(): Promise<Mods> {
  if (mods) return mods;
  const s = await import("../subscription/ai-subscription.service");
  mods = {
    prisma: (await import("../repositories/conversation.repository")).prisma,
    svc: s.aiSubscriptionService,
    deps: s.aiSubscriptionDeps,
    store: s.prismaUsageStore,
  };
  let n = 0;
  mods.deps.checkout = (async (p: { orderId: string; amount: number }) => {
    const id = `txn-${++n}-${randomUUID()}`;
    txns.set(id, { id, status: "PAID", relatedEntityType: "AI_SUBSCRIPTION", relatedEntityId: p.orderId, amount: String(p.amount) });
    return { transactionId: id, status: "PENDING", redirectUrl: "https://sandbox.example/pay", qrCodeUrl: null, provider: "VNPAY" };
  }) as any;
  mods.deps.getTransaction = (async (id: string) => txns.get(id) ?? null) as any;
  mods.deps.fetchPtEligibility = (async (userId: string) => ({ isApprovedPt: userId.startsWith("approved-") })) as any;

  const router = (await import("../routes/internal.routes")).default;
  const app = express();
  app.use(express.json());
  app.use("/internal", router);
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ success: false, error: { code: err.code } }));
  server = await new Promise<http.Server>((r) => {
    const sv = app.listen(0, "127.0.0.1", () => r(sv));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return mods;
}
test.after(async () => {
  server?.close();
  if (mods) await mods.prisma.$disconnect();
});

const activate = (orderId: string, transactionId: string) =>
  fetch(`${baseUrl}/internal/ai-subscriptions/orders/${orderId}/activate-after-payment`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-service-secret": SECRET },
    body: JSON.stringify({ transactionId }),
  });

test("purchase -> paid -> activated; a renewal starts when the running period ends; replays are idempotent", skipOpts, async () => {
  const m = await load();
  const user = `u-${randomUUID()}`;
  const now = new Date();
  m.deps.now = () => now;

  const first = await m.svc.purchase({ userId: user, role: "CLIENT", tier: "VIP" });
  assert.equal(first.order.status, "PENDING_PAYMENT");
  assert.equal(first.order.priceVnd, 99_000);
  assert.equal((await m.svc.getMine(user)).tier, "FREE", "nothing granted before payment");

  const r1 = await activate(first.order.id, first.payment.transactionId);
  assert.equal(r1.status, 200);
  const a1 = ((await r1.json()) as any).data;
  assert.equal(a1.status, "ACTIVE");
  assert.equal(new Date(a1.periodEnd).getTime() - new Date(a1.periodStart).getTime(), 30 * DAY);

  // replay: same answer, nothing moves
  const again = ((await (await activate(first.order.id, first.payment.transactionId)).json()) as any).data;
  assert.equal(again.periodStart, a1.periodStart);

  const renewal = await m.svc.purchase({ userId: user, role: "CLIENT", tier: "VIP" });
  const a2 = ((await (await activate(renewal.order.id, renewal.payment.transactionId)).json()) as any).data;
  assert.equal(a2.periodStart, a1.periodEnd, "renewal is queued behind the running period");

  const mine = await m.svc.getMine(user);
  assert.equal(mine.tier, "VIP");
  assert.equal(mine.activeOrder?.id, first.order.id);
  assert.equal(mine.upcomingOrders.length, 1);
});

test("activation refuses a transaction that is not exactly this order's payment", skipOpts, async () => {
  const m = await load();
  const user = `u-${randomUUID()}`;
  const p = await m.svc.purchase({ userId: user, role: "CLIENT", tier: "VIP" });
  txns.get(p.payment.transactionId).amount = "1000";
  assert.equal((await activate(p.order.id, p.payment.transactionId)).status, 400, "wrong amount");
  txns.get(p.payment.transactionId).amount = "99000";
  txns.get(p.payment.transactionId).status = "PENDING";
  assert.equal((await activate(p.order.id, p.payment.transactionId)).status, 400, "not paid");
  assert.equal((await activate(randomUUID(), p.payment.transactionId)).status, 404, "unknown order is 'unknown', not 'no'");
});

test("a CANCELLED order answers 409 NOT_ACTIVATABLE (payment-service refunds on it)", skipOpts, async () => {
  const m = await load();
  const user = `u-${randomUUID()}`;
  const p = await m.svc.purchase({ userId: user, role: "CLIENT", tier: "VIP" });
  await m.prisma.aiSubscriptionOrder.update({ where: { id: p.order.id }, data: { status: "CANCELLED" } });
  const r = await activate(p.order.id, p.payment.transactionId);
  assert.equal(r.status, 409);
  assert.equal(((await r.json()) as any).error.code, "NOT_ACTIVATABLE");
});

test("PT Pro is refused to a client; a VIP is refused while PT Pro runs", skipOpts, async () => {
  const m = await load();
  m.deps.now = () => new Date();
  await assert.rejects(m.svc.purchase({ userId: `u-${randomUUID()}`, role: "CLIENT", tier: "PT_PRO" }), /trainers/);
  // an approved trainer whose token still says CLIENT may buy it (user-service is the authority)
  const lagging = await m.svc.purchase({ userId: `approved-${randomUUID()}`, role: "CLIENT", tier: "PT_PRO" });
  assert.equal(lagging.order.tier, "PT_PRO");
  const pt = `pt-${randomUUID()}`;
  const p = await m.svc.purchase({ userId: pt, role: "PT", tier: "PT_PRO" });
  await activate(p.order.id, p.payment.transactionId);
  await assert.rejects(m.svc.purchase({ userId: pt, role: "PT", tier: "VIP" }), /higher plan/);
});

test("the Postgres counter never goes past its limit under concurrency", skipOpts, async () => {
  const m = await load();
  const user = `u-${randomUUID()}`;
  const results = await Promise.all(Array.from({ length: 20 }, () => m.store.tryIncrement(user, "chat:test", 5)));
  assert.equal(results.filter((r) => r != null).length, 5);
  assert.deepEqual(await m.store.read(user, ["chat:test"]), { "chat:test": 5 });
  await m.store.decrement(user, "chat:test");
  assert.deepEqual(await m.store.read(user, ["chat:test"]), { "chat:test": 4 });
});
