-- Gymini AI plans (VIP / PT Pro). Additive only: two new enums, two new tables, no change to any existing table.
-- Rollback of the code needs no data step (old code never reads these tables); dropping them is a separate, explicit decision.
CREATE TYPE "AiSubscriptionTier" AS ENUM ('VIP', 'PT_PRO');
CREATE TYPE "AiSubscriptionOrderStatus" AS ENUM ('PENDING_PAYMENT', 'ACTIVE', 'CANCELLED');

CREATE TABLE "ai_subscription_orders" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "tier" "AiSubscriptionTier" NOT NULL,
    "status" "AiSubscriptionOrderStatus" NOT NULL DEFAULT 'PENDING_PAYMENT',
    "price_vnd" INTEGER NOT NULL,
    "period_days" INTEGER NOT NULL,
    "chat_per_day" INTEGER NOT NULL,
    "chat_per_period" INTEGER NOT NULL,
    "heavy_per_period" INTEGER NOT NULL,
    "payment_transaction_id" TEXT,
    "period_start" TIMESTAMP(3),
    "period_end" TIMESTAMP(3),
    "activated_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ai_subscription_orders_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ai_subscription_orders_payment_transaction_id_key" ON "ai_subscription_orders"("payment_transaction_id");
CREATE INDEX "ai_subscription_orders_user_id_status_period_end_idx" ON "ai_subscription_orders"("user_id", "status", "period_end");

CREATE TABLE "ai_usage_counters" (
    "user_id" TEXT NOT NULL,
    "bucket" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ai_usage_counters_pkey" PRIMARY KEY ("user_id", "bucket")
);
