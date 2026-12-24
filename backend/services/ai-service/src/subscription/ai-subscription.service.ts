import { randomUUID } from "crypto";
import { logger } from "@gym-coach/shared";
import { prisma } from "../repositories/conversation.repository";
import { ApiError } from "../errors/api-error";
import { paymentClient } from "../clients/payment.client";
import { fetchPtMarketplaceEligibility } from "../clients/user.client";
import { AI_PLANS, canPurchase, isPaidTier, publicCatalogue, type PaidAiTier } from "./ai-plans";
import {
  consumeQuota,
  release,
  usageSummary,
  type ActiveOrder,
  type EntitlementSource,
  type QuotaDeps,
  type UsageStore,
} from "./ai-quota";

export const NOT_ACTIVATABLE = "NOT_ACTIVATABLE";
const DAY_MS = 24 * 60 * 60 * 1000;

/** payment-service turns this answer (409) into a full refund of the payment. */
export class AiSubscriptionNotActivatableError extends Error {
  readonly code = NOT_ACTIVATABLE;
  constructor(readonly currentStatus: string) {
    super(`AI plan order cannot be activated by this payment (status ${currentStatus})`);
    this.name = "AiSubscriptionNotActivatableError";
  }
}

// ── Persistence ────────────────────────────────────────────────────────────

export const prismaUsageStore: UsageStore = {
  async tryIncrement(userId, bucket, limit) {
    const rows = await prisma.$queryRaw<{ count: number }[]>`
      INSERT INTO "ai_usage_counters" ("user_id", "bucket", "count", "updated_at")
      VALUES (${userId}, ${bucket}, 1, NOW())
      ON CONFLICT ("user_id", "bucket")
      DO UPDATE SET "count" = "ai_usage_counters"."count" + 1, "updated_at" = NOW()
      WHERE "ai_usage_counters"."count" < ${limit}
      RETURNING "count"`;
    return rows.length > 0 ? Number(rows[0].count) : null;
  },
  async increment(userId, bucket) {
    const rows = await prisma.$queryRaw<{ count: number }[]>`
      INSERT INTO "ai_usage_counters" ("user_id", "bucket", "count", "updated_at")
      VALUES (${userId}, ${bucket}, 1, NOW())
      ON CONFLICT ("user_id", "bucket")
      DO UPDATE SET "count" = "ai_usage_counters"."count" + 1, "updated_at" = NOW()
      RETURNING "count"`;
    return Number(rows[0]?.count ?? 0);
  },
  async decrement(userId, bucket) {
    await prisma.$executeRaw`
      UPDATE "ai_usage_counters" SET "count" = GREATEST("count" - 1, 0), "updated_at" = NOW()
      WHERE "user_id" = ${userId} AND "bucket" = ${bucket}`;
  },
  async read(userId, buckets) {
    if (buckets.length === 0) return {};
    const rows = await prisma.aiUsageCounter.findMany({ where: { userId, bucket: { in: buckets } } });
    return Object.fromEntries(rows.map((r) => [r.bucket, r.count]));
  },
};

export const prismaEntitlements: EntitlementSource = {
  async activeOrder(userId, now) {
    const rows = await prisma.aiSubscriptionOrder.findMany({
      where: { userId, status: "ACTIVE", periodStart: { lte: now }, periodEnd: { gt: now } },
    });
    if (rows.length === 0) return null;
    rows.sort((a, b) => AI_PLANS[b.tier].rank - AI_PLANS[a.tier].rank);
    const r = rows[0];
    return {
      id: r.id,
      tier: r.tier,
      chatPerDay: r.chatPerDay,
      chatPerPeriod: r.chatPerPeriod,
      heavyPerPeriod: r.heavyPerPeriod,
      periodStart: r.periodStart!,
      periodEnd: r.periodEnd!,
    } satisfies ActiveOrder;
  },
};

export const quotaDeps: QuotaDeps = { store: prismaUsageStore, entitlements: prismaEntitlements };

/** Indirection point for tests, same pattern as personalizedServiceDeps. */
export const aiSubscriptionDeps = {
  checkout: paymentClient.checkoutAiSubscription.bind(paymentClient),
  getTransaction: paymentClient.getTransaction.bind(paymentClient),
  fetchPtEligibility: fetchPtMarketplaceEligibility,
  now: () => new Date(),
};

function view(order: {
  id: string; tier: PaidAiTier; status: string; priceVnd: number; periodDays: number;
  chatPerDay: number; chatPerPeriod: number; heavyPerPeriod: number;
  periodStart: Date | null; periodEnd: Date | null; createdAt: Date; activatedAt: Date | null;
}) {
  return {
    id: order.id,
    tier: order.tier,
    planName: AI_PLANS[order.tier].name,
    status: order.status,
    priceVnd: order.priceVnd,
    periodDays: order.periodDays,
    chatPerDay: order.chatPerDay,
    chatPerPeriod: order.chatPerPeriod,
    heavyPerPeriod: order.heavyPerPeriod,
    periodStart: order.periodStart?.toISOString() ?? null,
    periodEnd: order.periodEnd?.toISOString() ?? null,
    activatedAt: order.activatedAt?.toISOString() ?? null,
    createdAt: order.createdAt.toISOString(),
  };
}

/**
 * The JWT role can lag behind a PT approval (user-service flags isPT before auth's role becomes PT), so a
 * trainer-only plan also accepts a caller user-service reports as an APPROVED PT — the same authority the
 * marketplace uses for sellers. Fail-closed: if user-service cannot answer, only the token's role counts.
 */
async function isApprovedTrainer(tier: PaidAiTier, userId: string): Promise<boolean> {
  if (!AI_PLANS[tier].purchasableBy.includes("PT")) return false;
  try {
    return (await aiSubscriptionDeps.fetchPtEligibility(userId))?.isApprovedPt === true;
  } catch {
    return false;
  }
}

export const aiSubscriptionService = {
  catalogue(role?: string) {
    return publicCatalogue(role);
  },

  /** The caller's plan in force, renewals already paid for, and what is used of the allowance. */
  async getMine(userId: string) {
    const now = aiSubscriptionDeps.now();
    const [usage, active, upcoming] = await Promise.all([
      usageSummary({ ...quotaDeps, now: () => now }, userId),
      prismaEntitlements.activeOrder(userId, now),
      prisma.aiSubscriptionOrder.findMany({
        where: { userId, status: "ACTIVE", periodStart: { gt: now } },
        orderBy: { periodStart: "asc" },
      }),
    ]);
    const activeRow = active ? await prisma.aiSubscriptionOrder.findUnique({ where: { id: active.id } }) : null;
    return {
      tier: usage.tier,
      activeOrder: activeRow ? view(activeRow) : null,
      upcomingOrders: upcoming.map(view),
      usage,
    };
  },

  async listOrders(userId: string) {
    const rows = await prisma.aiSubscriptionOrder.findMany({
      where: { userId, status: { not: "PENDING_PAYMENT" } },
      orderBy: { createdAt: "desc" },
      take: 24,
    });
    return rows.map(view);
  },

  /**
   * Starts a purchase: freezes the plan's current price and allowance onto a new order, then opens
   * a gateway checkout for it. Nothing is granted here — the order activates on payment-service's
   * activate-after-payment callback once the gateway confirms the money.
   */
  async purchase(params: {
    userId: string;
    role?: string;
    tier: unknown;
    provider?: string;
    platform?: "web" | "mobile";
    returnBaseUrl?: string;
  }) {
    const { userId, role } = params;
    if (!isPaidTier(params.tier)) {
      throw new ApiError("VALIDATION_ERROR", "Unknown AI plan", 400);
    }
    const tier = params.tier;
    if (!canPurchase(tier, role) && !(await isApprovedTrainer(tier, userId))) {
      throw new ApiError("AI_SUBSCRIPTION_NOT_ELIGIBLE", "This plan is only available to approved trainers", 403);
    }

    const now = aiSubscriptionDeps.now();
    const current = await prismaEntitlements.activeOrder(userId, now);
    if (current && AI_PLANS[current.tier].rank > AI_PLANS[tier].rank) {
      throw new ApiError(
        "AI_SUBSCRIPTION_DOWNGRADE_NOT_ALLOWED",
        "You already have a higher plan running; buy this one after it ends",
        409,
      );
    }

    const plan = AI_PLANS[tier];
    const order = await prisma.aiSubscriptionOrder.create({
      data: {
        userId,
        tier,
        status: "PENDING_PAYMENT",
        priceVnd: plan.priceVnd,
        periodDays: plan.periodDays,
        chatPerDay: plan.chatPerDay,
        chatPerPeriod: plan.chatPerPeriod,
        heavyPerPeriod: plan.heavyPerPeriod,
      },
    });

    // Left PENDING_PAYMENT if checkout fails: a lost response may still have created the payment, and a
    // late PAID for it must find an activatable order rather than refund someone who meant to buy.
    let payment: Awaited<ReturnType<typeof aiSubscriptionDeps.checkout>>;
    try {
      payment = await aiSubscriptionDeps.checkout({
        orderId: order.id,
        buyerId: userId,
        amount: plan.priceVnd,
        idempotencyKey: `ai-subscription:${order.id}:checkout:${randomUUID()}`,
        provider: params.provider,
        orderInfo: `Gymini ${plan.name} ${plan.periodDays} ngay`.slice(0, 100),
        platform: params.platform,
        returnBaseUrl: params.returnBaseUrl,
      });
    } catch (err) {
      logger.warn({ orderId: order.id, code: (err as { code?: string }).code, message: (err as Error).message }, "[ai-subscription] checkout failed");
      throw new ApiError("PAYMENT_FAILED", "Could not open the payment gateway; please try again shortly", 502);
    }

    const updated = await prisma.aiSubscriptionOrder.update({
      where: { id: order.id },
      data: { paymentTransactionId: payment.transactionId },
    });
    return { order: view(updated), payment };
  },

  /**
   * payment-service's callback once the gateway confirmed payment. Verifies the transaction itself
   * (PAID, this order, this exact price) instead of trusting the caller. Idempotent: a replay finds
   * the order ACTIVE and returns it. A renewal of a tier that is still running starts when it ends;
   * serialised per user so two renewals paid at once cannot both start at the same moment.
   */
  async activateAfterPayment(orderId: string, transactionId: string) {
    const txn = await aiSubscriptionDeps.getTransaction(transactionId);
    const order = await prisma.aiSubscriptionOrder.findUnique({ where: { id: orderId } });
    if (!order) {
      // Unknown, not a "no": payment-service retries and never refunds on this.
      throw new ApiError("AI_SUBSCRIPTION_ORDER_NOT_FOUND", "Order not found", 404);
    }
    if (
      !txn ||
      txn.status !== "PAID" ||
      txn.relatedEntityType !== "AI_SUBSCRIPTION" ||
      txn.relatedEntityId !== orderId ||
      Math.round(Number(txn.amount)) !== order.priceVnd
    ) {
      throw new ApiError("AI_SUBSCRIPTION_ACTIVATION_FAILED", "Transaction verification failed", 400);
    }

    const activated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`ai-subscription:${order.userId}`}))::text AS locked`;
      const fresh = await tx.aiSubscriptionOrder.findUniqueOrThrow({ where: { id: orderId } });
      if (fresh.status === "ACTIVE") return fresh;
      if (fresh.status === "CANCELLED") throw new AiSubscriptionNotActivatableError(fresh.status);

      const now = aiSubscriptionDeps.now();
      const running = await tx.aiSubscriptionOrder.findFirst({
        where: { userId: fresh.userId, tier: fresh.tier, status: "ACTIVE", periodEnd: { gt: now } },
        orderBy: { periodEnd: "desc" },
      });
      const start = running?.periodEnd && running.periodEnd > now ? running.periodEnd : now;
      return tx.aiSubscriptionOrder.update({
        where: { id: orderId },
        data: {
          status: "ACTIVE",
          activatedAt: now,
          periodStart: start,
          periodEnd: new Date(start.getTime() + fresh.periodDays * DAY_MS),
          paymentTransactionId: fresh.paymentTransactionId ?? transactionId,
        },
      });
    });
    logger.info({ orderId, userId: activated.userId, tier: activated.tier }, "[ai-subscription] activated");
    return view(activated);
  },

  consume: (p: { userId: string; role?: string; kind: "chat" | "heavy" }) => consumeQuota(quotaDeps, p),
  release: (userId: string, buckets: string[]) => release(quotaDeps, userId, buckets),
};
