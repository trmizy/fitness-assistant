/**
 * Mua gói tập PT qua cổng thanh toán: checkout, kích hoạt sau thanh toán, adopt sau khi mua.
 * payment-service / user-service / fitness-service được giả lập; DB là thật và BẮT BUỘC là DB *_test (nếu không thì skip).
 *
 *   DATABASE_URL=postgresql://.../gymcoach_ai_xxx_test npx tsx --test --test-force-exit src/__tests__/training-package-purchase.integration.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import axios from "axios";
import { LambdaClient } from "@aws-sdk/client-lambda";
import app from "../app";
import { prisma } from "../repositories/conversation.repository";
import { marketplaceService, marketplaceDeps, PackagePurchaseNotActivatableError } from "../services/marketplace.service";
import { paymentClient } from "../clients/payment.client";
import { planModerationAnalysisService } from "../services/plan-moderation-analysis.service";
import { PlanStatus } from "../generated/prisma";

const isolated = /_test(\?|$)/.test(process.env.DATABASE_URL ?? "");
const dbTest = (name: string, fn: () => Promise<void>) => test(name, { skip: isolated ? false : "needs a *_test DATABASE_URL" }, fn);

const original = { ...marketplaceDeps };
const originalAnalyze = planModerationAnalysisService.analyze;
const checkoutCalls: any[] = [];
const transactions = new Map<string, any>();

test.beforeEach(() => {
  checkoutCalls.length = 0;
  // Republish chạy phân tích kiểm duyệt bằng LLM: test không gọi model.
  planModerationAnalysisService.analyze = async () => ({ concerns: [], confidenceScore: 0.5, recommendation: "needs_review", explanationForAdmin: "stub", usedFallback: true });
  marketplaceDeps.fetchPtMarketplaceEligibility = async () => ({ isApprovedPt: true }) as any;
  marketplaceDeps.validateMarketplaceSchedulesMappable = async (items: any[]) => new Set(items.map((i) => i.listingId));
  marketplaceDeps.checkout = async (params: any) => {
    checkoutCalls.push(params);
    return { transactionId: `txn-${randomUUID()}`, status: "PENDING", redirectUrl: "https://gateway.example/pay", qrCodeUrl: null, provider: "VNPAY" };
  };
  marketplaceDeps.getTransaction = async (id: string) => transactions.get(id) ?? null;
});
test.after(async () => {
  Object.assign(marketplaceDeps, original);
  planModerationAnalysisService.analyze = originalAnalyze;
  await prisma.$disconnect();
});

async function seedPackage(price = 100000) {
  const sellerId = `pt-${randomUUID()}`;
  const plan = await prisma.workoutPlan.create({
    data: {
      userId: sellerId,
      name: "Paid plan",
      goal: "MUSCLE_GAIN",
      duration: 4,
      daysPerWeek: 1,
      status: PlanStatus.COMPLETED,
      plan: { weeklySchedule: [{ day: "Day 1", exercises: [{ exerciseId: "ex-1", name: "Squat", sets: 3, reps: "8-12" }] }] },
    },
  });
  const listing = await prisma.publishedPlan.create({
    data: { sourcePlanId: plan.id, publisherId: sellerId, title: "Paid listing", goal: "MUSCLE_GAIN", moderationStatus: "APPROVED", publishedAt: new Date() },
  });
  const pkg = await prisma.trainingPackage.create({ data: { sellerId, publishedPlanId: listing.id, name: "Package", price } });
  return { sellerId, listing, pkg };
}

/** A PAID transaction exactly as payment-service stores it for this purchase (Decimal amount arrives as a string). */
function paidTxn(purchase: { id: string; buyerId: string; priceAtPurchase: number }, overrides: Record<string, unknown> = {}) {
  const id = `txn-${randomUUID()}`;
  transactions.set(id, {
    id,
    status: "PAID",
    relatedEntityType: "TRAINING_PACKAGE_PURCHASE",
    relatedEntityId: purchase.id,
    payerId: purchase.buyerId,
    amount: purchase.priceAtPurchase.toFixed(2),
    ...overrides,
  });
  return id;
}

const find = (id: string) => prisma.trainingPackagePurchase.findUniqueOrThrow({ where: { id } });
const adoptInput = { startDate: "2026-12-14", selectedWeekdays: [1] };

// ── checkout body ───────────────────────────────────────────────────────────

test("checkout body carries the training-package purpose; the default stays Personalized Service", async () => {
  const bodies: any[] = [];
  const post = axios.post;
  const lambdaName = process.env.PAYMENT_LAMBDA_NAME;
  delete process.env.PAYMENT_LAMBDA_NAME;
  (axios as any).post = async (_url: string, body: any) => {
    bodies.push(body);
    return { data: { data: { transactionId: "t", status: "PENDING", redirectUrl: null, qrCodeUrl: null, provider: "VNPAY" } } };
  };
  try {
    const base = { orderId: "p1", sellerId: "pt1", buyerId: "c1", amount: 100000, platformRate: "0.1000", idempotencyKey: "k" };
    await paymentClient.checkout({ ...base, purpose: "TRAINING_PACKAGE_PURCHASE", relatedEntityType: "TRAINING_PACKAGE_PURCHASE" });
    await paymentClient.checkout(base);
  } finally {
    (axios as any).post = post;
    if (lambdaName) process.env.PAYMENT_LAMBDA_NAME = lambdaName;
  }
  assert.equal(bodies[0].purpose, "TRAINING_PACKAGE_PURCHASE");
  assert.equal(bodies[0].relatedEntityType, "TRAINING_PACKAGE_PURCHASE");
  assert.equal(bodies[0].relatedEntityId, "p1");
  assert.deepEqual(bodies[0].rates, { platformRate: "0.1000", ptRate: "0.9000", gymRate: "0" });
  assert.deepEqual(bodies[0].parties, { ptUserId: "pt1", clientUserId: "c1" });
  assert.equal(bodies[0].sourceService, "ai-service");
  assert.equal(bodies[1].purpose, "PERSONALIZED_SERVICE_PURCHASE");
  assert.equal(bodies[1].relatedEntityType, "PERSONALIZED_SERVICE_PURCHASE");
});

// ── purchase ────────────────────────────────────────────────────────────────

dbTest("purchase opens a gateway checkout, leaves the row PENDING and reuses it on retry", async () => {
  const { pkg, sellerId } = await seedPackage();
  const buyerId = `c-${randomUUID()}`;

  const first = await marketplaceService.purchasePackage(pkg.id, buyerId, "ZALOPAY", "mobile", "https://x.example");
  assert.equal(first.purchase.status, "PENDING");
  assert.equal(first.purchase.paymentTransactionId, first.payment.transactionId);
  assert.ok(first.payment.redirectUrl);
  const call = checkoutCalls[0];
  assert.equal(call.purpose, "TRAINING_PACKAGE_PURCHASE");
  assert.equal(call.relatedEntityType, "TRAINING_PACKAGE_PURCHASE");
  assert.equal(call.orderId, first.purchase.id);
  assert.equal(call.sellerId, sellerId);
  assert.equal(call.amount, 100000);
  assert.equal(call.provider, "ZALOPAY");
  assert.equal(call.platform, "mobile");
  assert.equal(call.returnBaseUrl, "https://x.example");
  assert.ok(Number(call.platformRate) >= 0.1);

  const second = await marketplaceService.purchasePackage(pkg.id, buyerId);
  assert.equal(second.purchase.id, first.purchase.id);
  assert.notEqual(checkoutCalls[1].idempotencyKey, checkoutCalls[0].idempotencyKey);
});

dbTest("purchase refuses own package (403), archived package (404) and an already PAID one (409)", async () => {
  const { pkg, sellerId } = await seedPackage();
  const buyerId = `c-${randomUUID()}`;
  await assert.rejects(marketplaceService.purchasePackage(pkg.id, sellerId), (e: any) => e.statusCode === 403);

  const { purchase } = await marketplaceService.purchasePackage(pkg.id, buyerId);
  await marketplaceService.activatePackagePurchase(purchase.id, paidTxn(purchase));
  await assert.rejects(marketplaceService.purchasePackage(pkg.id, buyerId), (e: any) => e.statusCode === 409);

  await prisma.trainingPackage.update({ where: { id: pkg.id }, data: { status: "ARCHIVED" } });
  await assert.rejects(marketplaceService.purchasePackage(pkg.id, `c-${randomUUID()}`), (e: any) => e.statusCode === 404);
});

dbTest("a failed checkout keeps the purchase PENDING and never forwards an internal 401", async () => {
  const { pkg } = await seedPackage();
  const buyerId = `c-${randomUUID()}`;
  marketplaceDeps.checkout = async () => {
    throw Object.assign(new Error("unauthorized"), { status: 401 });
  };
  await assert.rejects(marketplaceService.purchasePackage(pkg.id, buyerId), (e: any) => e.statusCode === 502 && e.code === "PAYMENT_FAILED");
  const row = await prisma.trainingPackagePurchase.findUniqueOrThrow({ where: { packageId_buyerId: { packageId: pkg.id, buyerId } } });
  assert.equal(row.status, "PENDING");
});

dbTest("an activation that lands while a second checkout is open keeps the winning transaction id", async () => {
  const { pkg } = await seedPackage();
  const buyerId = `c-${randomUUID()}`;
  const { purchase } = await marketplaceService.purchasePackage(pkg.id, buyerId);
  const winner = paidTxn(purchase);
  marketplaceDeps.checkout = async () => {
    await marketplaceService.activatePackagePurchase(purchase.id, winner);
    return { transactionId: "txn-late", status: "PENDING", redirectUrl: null, qrCodeUrl: null, provider: "VNPAY" };
  };
  await marketplaceService.purchasePackage(pkg.id, buyerId);
  const row = await find(purchase.id);
  assert.equal(row.status, "PAID");
  assert.equal(row.paymentTransactionId, winner);
});

// ── activation ──────────────────────────────────────────────────────────────

dbTest("activation is idempotent and a different paid transaction is NOT_ACTIVATABLE", async () => {
  const { pkg } = await seedPackage();
  const { purchase } = await marketplaceService.purchasePackage(pkg.id, `c-${randomUUID()}`);
  // Archived after the customer paid: still activates.
  await prisma.trainingPackage.update({ where: { id: pkg.id }, data: { status: "ARCHIVED" } });

  const txnId = paidTxn(purchase);
  const first = await marketplaceService.activatePackagePurchase(purchase.id, txnId);
  assert.equal(first.status, "PAID");
  assert.ok(first.purchasedAt);
  const again = await marketplaceService.activatePackagePurchase(purchase.id, txnId);
  assert.equal(again.purchasedAt?.getTime(), first.purchasedAt?.getTime());

  await assert.rejects(
    marketplaceService.activatePackagePurchase(purchase.id, paidTxn(purchase)),
    (e: any) => e instanceof PackagePurchaseNotActivatableError && e.code === "NOT_ACTIVATABLE" && e.currentStatus === "PAID",
  );
  assert.equal((await find(purchase.id)).paymentTransactionId, txnId);
});

dbTest("activation refuses a transaction that does not match (400) and an unknown purchase (404)", async () => {
  const { pkg } = await seedPackage();
  const { purchase } = await marketplaceService.purchasePackage(pkg.id, `c-${randomUUID()}`);
  const mismatches: Record<string, unknown>[] = [
    { status: "PENDING" },
    { relatedEntityType: "PERSONALIZED_SERVICE_PURCHASE" },
    { relatedEntityId: "another-purchase" },
    { payerId: "someone-else" },
    { amount: "1000.00" },
  ];
  for (const m of mismatches) {
    await assert.rejects(
      marketplaceService.activatePackagePurchase(purchase.id, paidTxn(purchase, m)),
      (e: any) => e.statusCode === 400,
      JSON.stringify(m),
    );
  }
  await assert.rejects(marketplaceService.activatePackagePurchase(purchase.id, "txn-missing"), (e: any) => e.statusCode === 400);
  assert.equal((await find(purchase.id)).status, "PENDING");
  await assert.rejects(marketplaceService.activatePackagePurchase(randomUUID(), "txn-missing"), (e: any) => e.statusCode === 404);
});

dbTest("internal route: secret required, 400 without transactionId, 409 body is what payment-service reads", async () => {
  const secret = "test-internal-secret";
  const previous = process.env.INTERNAL_SERVICE_SECRET;
  process.env.INTERNAL_SERVICE_SECRET = secret;
  const server = app.listen(0);
  try {
    const { pkg } = await seedPackage();
    const { purchase } = await marketplaceService.purchasePackage(pkg.id, `c-${randomUUID()}`);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/training-packages/purchases/${purchase.id}/activate-after-payment`;
    const post = async (body: unknown, key?: string) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(key ? { "x-service-secret": key } : {}) },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as any };
    };

    assert.equal((await post({ transactionId: "x" })).status, 401);
    assert.equal((await post({}, secret)).status, 400);
    const ok = await post({ transactionId: paidTxn(purchase) }, secret);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.success, true);
    assert.equal(ok.body.data.status, "PAID");
    const other = await post({ transactionId: paidTxn(purchase) }, secret);
    assert.equal(other.status, 409);
    assert.equal(other.body.error.code, "NOT_ACTIVATABLE");
    assert.equal(other.body.error.currentStatus, "PAID");
  } finally {
    server.close();
    process.env.INTERNAL_SERVICE_SECRET = previous;
  }
});

// ── adopt ───────────────────────────────────────────────────────────────────

dbTest("adopt: 402 until this user's purchase is PAID, then allowed even after the package is archived", async () => {
  const { pkg, listing } = await seedPackage();
  const buyerId = `c-${randomUUID()}`;
  const needsPayment = (who: string) =>
    assert.rejects(marketplaceService.adoptPlan(who, listing.id, adoptInput), (e: any) => e.statusCode === 402 && e.code === "PAYMENT_REQUIRED");

  await needsPayment(buyerId);
  const { purchase } = await marketplaceService.purchasePackage(pkg.id, buyerId);
  await needsPayment(buyerId); // still PENDING
  await marketplaceService.activatePackagePurchase(purchase.id, paidTxn(purchase));
  await needsPayment(`c-${randomUUID()}`); // somebody else's purchase grants nothing

  const post = axios.post;
  (axios as any).post = async () => ({ data: { imported: true } });
  try {
    assert.deepEqual(await marketplaceService.adoptPlan(buyerId, listing.id, adoptInput), { imported: true });
    await prisma.trainingPackage.update({ where: { id: pkg.id }, data: { status: "ARCHIVED" } });
    await marketplaceService.adoptPlan(buyerId, listing.id, adoptInput);
  } finally {
    (axios as any).post = post;
  }
  const adoptions = await prisma.planAdoption.findMany({ where: { publishedPlanId: listing.id, adopterId: buyerId } });
  assert.equal(adoptions.length, 2);
  assert.ok(adoptions.every((a) => a.accessBasis === "purchased" && a.purchaseId === purchase.id));
});

// ── versions ────────────────────────────────────────────────────────────────

/** republishVersion thật + admin duyệt thật. */
async function republishAndApprove(sellerId: string, previousId: string) {
  const next = await marketplaceService.republishVersion(sellerId, previousId, { changelog: "more volume" });
  await marketplaceService.reviewAction(next.id, "APPROVE", undefined, "admin-test");
  return next;
}

async function withImportStub(fn: () => Promise<void>) {
  const post = axios.post;
  (axios as any).post = async () => ({ data: { imported: true } });
  try {
    await fn();
  } finally {
    (axios as any).post = post;
  }
}

const needsPayment = (who: string, listingId: string) =>
  assert.rejects(marketplaceService.adoptPlan(who, listingId, adoptInput), (e: any) => e.statusCode === 402 && e.code === "PAYMENT_REQUIRED");

dbTest("republish keeps the plan paid: non-buyer gets 402 on every version, the buyer can adopt the new ones", async () => {
  const { sellerId, listing, pkg } = await seedPackage();
  const buyerId = `c-${randomUUID()}`;
  const { purchase } = await marketplaceService.purchasePackage(pkg.id, buyerId);
  await marketplaceService.activatePackagePurchase(purchase.id, paidTxn(purchase));

  const v2 = await republishAndApprove(sellerId, listing.id);
  const v3 = await republishAndApprove(sellerId, v2.id);
  const other = `c-${randomUUID()}`;
  for (const id of [listing.id, v2.id, v3.id]) await needsPayment(other, id);

  // Bản mới hiện giá của gói gốc để còn mua được.
  const detail = await marketplaceService.getApprovedDetail(v3.id);
  assert.deepEqual(detail.packages, [{ id: pkg.id, name: "Package", price: 100000 }]);
  const mine = await marketplaceService.listMine(sellerId);
  assert.ok(mine.every((l) => l.packages.length === 1));

  await withImportStub(async () => {
    await marketplaceService.adoptPlan(buyerId, v3.id, adoptInput);
  });
  const adoption = await prisma.planAdoption.findFirstOrThrow({ where: { publishedPlanId: v3.id, adopterId: buyerId } });
  assert.equal(adoption.accessBasis, "purchased");
  assert.equal(adoption.purchaseId, purchase.id);

  // Gỡ bán gói gốc: cả dòng thành miễn phí, đúng như listing một version.
  await marketplaceService.archivePackage(pkg.id, sellerId);
  await withImportStub(async () => {
    await marketplaceService.adoptPlan(other, v3.id, adoptInput);
  });
});

dbTest("deleting versions keeps the package, the paid purchase and the chain", async () => {
  const { sellerId, listing, pkg } = await seedPackage();
  const buyerId = `c-${randomUUID()}`;
  const { purchase } = await marketplaceService.purchasePackage(pkg.id, buyerId);
  await marketplaceService.activatePackagePurchase(purchase.id, paidTxn(purchase));
  const v2 = await republishAndApprove(sellerId, listing.id);
  const v3 = await republishAndApprove(sellerId, v2.id);

  await marketplaceService.withdraw(v2.id, sellerId); // bản giữa
  assert.equal((await prisma.publishedPlan.findUniqueOrThrow({ where: { id: v3.id } })).previousVersionId, listing.id);
  await marketplaceService.withdraw(listing.id, sellerId); // bản gốc đang giữ gói
  assert.equal((await prisma.publishedPlan.findUniqueOrThrow({ where: { id: v3.id } })).previousVersionId, null);

  assert.equal((await prisma.trainingPackage.findUniqueOrThrow({ where: { id: pkg.id } })).publishedPlanId, v3.id);
  assert.equal((await find(purchase.id)).status, "PAID");
  await needsPayment(`c-${randomUUID()}`, v3.id);
  await withImportStub(async () => {
    await marketplaceService.adoptPlan(buyerId, v3.id, adoptInput);
  });
});

dbTest("only an unapproved version left: the package follows it but is not sold until approval", async () => {
  const { sellerId, listing, pkg } = await seedPackage();
  const v2 = await marketplaceService.republishVersion(sellerId, listing.id, { changelog: "pending" });
  await marketplaceService.withdraw(listing.id, sellerId);

  await assert.rejects(marketplaceService.purchasePackage(pkg.id, `c-${randomUUID()}`), (e: any) => e.statusCode === 404);
  const browsed = await marketplaceService.browsePackages({ limit: 50 });
  assert.ok(!browsed.items.some((p) => p.id === pkg.id));

  await marketplaceService.reviewAction(v2.id, "APPROVE", undefined, "admin-test");
  await needsPayment(`c-${randomUUID()}`, v2.id);
  await marketplaceService.purchasePackage(pkg.id, `c-${randomUUID()}`);
});

// ── withdraw ────────────────────────────────────────────────────────────────

const browsedIds = async (viewerId: string) => (await marketplaceService.browse({ limit: 50, viewerId })).items.map((i) => i.id);
const notFound = (p: Promise<unknown>) => assert.rejects(p, (e: any) => e.statusCode === 404);

dbTest("withdrawing a bought single-version listing hides it: package archived, purchase kept, buyer still adopts", async () => {
  const { sellerId, listing, pkg } = await seedPackage();
  const buyerId = `c-${randomUUID()}`;
  const stranger = `c-${randomUUID()}`;
  const { purchase } = await marketplaceService.purchasePackage(pkg.id, buyerId);
  await marketplaceService.activatePackagePurchase(purchase.id, paidTxn(purchase));

  await marketplaceService.withdraw(listing.id, sellerId);
  await marketplaceService.withdraw(listing.id, sellerId); // bấm lại: không đổi gì

  const row = await prisma.publishedPlan.findUniqueOrThrow({ where: { id: listing.id } });
  assert.ok(row.withdrawnAt);
  assert.equal((await prisma.trainingPackage.findUniqueOrThrow({ where: { id: pkg.id } })).status, "ARCHIVED");
  assert.equal((await find(purchase.id)).status, "PAID");

  // Người chưa mua và publisher không còn thấy, không mua/áp dụng được.
  assert.ok(!(await browsedIds(stranger)).includes(listing.id));
  await notFound(marketplaceService.getApprovedDetail(listing.id, stranger));
  await notFound(marketplaceService.listVersionHistory(listing.id, { userId: stranger }));
  await notFound(marketplaceService.adoptPlan(stranger, listing.id, adoptInput));
  await notFound(marketplaceService.purchasePackage(pkg.id, stranger));
  assert.deepEqual(await marketplaceService.listMine(sellerId), []);
  assert.ok(!(await marketplaceService.listForModeration("APPROVED")).some((l) => l.id === listing.id));
  await notFound(marketplaceService.createPackage(sellerId, listing.id, "Again", 1000));
  await assert.rejects(
    marketplaceService.republishVersion(sellerId, listing.id, { changelog: "x" }),
    (e: any) => e.statusCode === 409,
  );

  // Người đã mua: vẫn thấy và áp dụng được.
  assert.ok((await browsedIds(buyerId)).includes(listing.id));
  assert.equal((await marketplaceService.getApprovedDetail(listing.id, buyerId)).id, listing.id);
  await withImportStub(async () => {
    await marketplaceService.adoptPlan(buyerId, listing.id, adoptInput);
  });
});

dbTest("withdrawing with a pending version hides the whole line; a checkout paid afterwards still activates", async () => {
  const { sellerId, listing, pkg } = await seedPackage();
  const buyerId = `c-${randomUUID()}`;
  const { purchase } = await marketplaceService.purchasePackage(pkg.id, buyerId); // chưa trả xong
  const v2 = await marketplaceService.republishVersion(sellerId, listing.id, { changelog: "pending" });

  await marketplaceService.withdraw(listing.id, sellerId);
  await assert.rejects(marketplaceService.reviewAction(v2.id, "APPROVE", undefined, "admin-test"), (e: any) => e.statusCode === 409);

  await marketplaceService.activatePackagePurchase(purchase.id, paidTxn(purchase));
  await withImportStub(async () => {
    await marketplaceService.adoptPlan(buyerId, listing.id, adoptInput);
  });
});

dbTest("withdrawing a listing nobody bought still deletes it", async () => {
  const { sellerId, listing, pkg } = await seedPackage();
  await marketplaceService.withdraw(listing.id, sellerId);
  assert.equal(await prisma.publishedPlan.findUnique({ where: { id: listing.id } }), null);
  assert.equal(await prisma.trainingPackage.findUnique({ where: { id: pkg.id } }), null);
});

dbTest("admin delete follows the same rule: a bought listing is only hidden, an unbought one is deleted", async () => {
  const bought = await seedPackage();
  const buyerId = `c-${randomUUID()}`;
  const { purchase } = await marketplaceService.purchasePackage(bought.pkg.id, buyerId);
  await marketplaceService.activatePackagePurchase(purchase.id, paidTxn(purchase));

  const result = await marketplaceService.adminDeleteApproved(bought.listing.id, "admin-test");
  assert.equal(result.hidden, true);
  assert.equal((await find(purchase.id)).status, "PAID");
  assert.equal((await prisma.trainingPackage.findUniqueOrThrow({ where: { id: bought.pkg.id } })).status, "ARCHIVED");
  await notFound(marketplaceService.getApprovedDetail(bought.listing.id, `c-${randomUUID()}`));
  await withImportStub(async () => {
    await marketplaceService.adoptPlan(buyerId, bought.listing.id, adoptInput);
  });

  const unbought = await seedPackage();
  assert.equal((await marketplaceService.adminDeleteApproved(unbought.listing.id, "admin-test")).hidden, false);
  assert.equal(await prisma.publishedPlan.findUnique({ where: { id: unbought.listing.id } }), null);
});

// ── adopt on AWS ────────────────────────────────────────────────────────────

dbTest("on AWS adopt reaches fitness through Lambda invoke (no service URL); errors and crashes are not recorded as adoptions", async () => {
  const { listing, pkg } = await seedPackage();
  await marketplaceService.archivePackage(pkg.id, listing.publisherId); // miễn phí
  const previous = { name: process.env.FITNESS_LAMBDA_NAME, send: LambdaClient.prototype.send };
  process.env.FITNESS_LAMBDA_NAME = "fitness-test";
  const events: any[] = [];
  let reply: unknown = { statusCode: 201, body: JSON.stringify({ imported: true }) };
  (LambdaClient.prototype as any).send = async (command: any) => {
    events.push({ fn: command.input.FunctionName, ...JSON.parse(Buffer.from(command.input.Payload).toString()) });
    return { StatusCode: 200, Payload: Buffer.from(JSON.stringify(reply)) };
  };
  const adopter = `c-${randomUUID()}`;
  try {
    assert.deepEqual(await marketplaceService.adoptPlan(adopter, listing.id, adoptInput), { imported: true });
    assert.equal(events[0].fn, "fitness-test");
    assert.equal(events[0].rawPath, "/workouts/from-ai-plan");
    assert.equal(events[0].headers["x-user-id"], adopter);

    reply = { statusCode: 409, body: JSON.stringify({ error: { message: "Already scheduled" } }) };
    await assert.rejects(marketplaceService.adoptPlan(adopter, listing.id, adoptInput), (e: any) => e.statusCode === 409 && /Already scheduled/.test(e.message));
    reply = { errorMessage: "boom", errorType: "Error" };
    await assert.rejects(marketplaceService.adoptPlan(adopter, listing.id, adoptInput), (e: any) => e.statusCode === 502);
  } finally {
    LambdaClient.prototype.send = previous.send;
    if (previous.name) process.env.FITNESS_LAMBDA_NAME = previous.name;
    else delete process.env.FITNESS_LAMBDA_NAME;
  }
  assert.equal(await prisma.planAdoption.count({ where: { publishedPlanId: listing.id, adopterId: adopter } }), 1);
});
