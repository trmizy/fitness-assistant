/**
 * Gymini AI plans: the catalogue (price + monthly allowance) and the cost model it was priced from.
 *
 * One file on purpose. The price of a plan is only defensible next to what one unit of its allowance
 * costs us, so the two live together and a test (ai-plans.test.ts) fails if a future edit makes any
 * paid plan lose money even when a subscriber uses every unit of it.
 *
 * Units. Every billable AI route draws from one of two buckets:
 *   - "chat":  POST /ai/ask, /ai/ask/stream — one coach answer.
 *   - "heavy": every route behind the "ai-expensive" rate limiter (plan generate/adjust/explain,
 *              quick workout, InBody interpretation, image chat, goal image, day-macro estimate,
 *              marketplace improvement suggestions) and every queued plan generation.
 * Service-originated advisory calls (cycle analysis, roadmap drafts…) are NOT metered here: they are
 * triggered by normal app use, fitness-service already degrades when ai-service refuses one, and they
 * stay bounded by the per-minute "ai-internal" limiter.
 *
 * Cost model (ESTIMATES — confirm against the AWS bill before changing a price):
 *   Model: Amazon Nova Pro, list price 0.0008 USD / 1K input tokens, 0.0032 USD / 1K output tokens.
 *   chat  ≈ 4,500 input + 500 output tokens — measured average of the nutrition eval run
 *           (test/ai-quality-eval, baseline-novapro: 140,253 in / 14,496 out over 31 cases).
 *   heavy ≈ 10,000 input + 3,000 output tokens — plan/vision calls carry the catalogue / an image and
 *           return long JSON (consistent with the 6-call sprint run ≈ 0.058 USD, docs/ai/).
 *   A safety margin is added on top (history, retries, embeddings), see COST_MODEL.
 */

export type AiTier = "FREE" | "VIP" | "PT_PRO";
export type PaidAiTier = Exclude<AiTier, "FREE">;
export type QuotaKind = "chat" | "heavy";

/** Roles as they arrive in req.context.role (uppercased before comparison). */
export type BuyerRole = "CLIENT" | "PT" | "ADMIN" | string;

export interface AiPlan {
  tier: AiTier;
  name: string;
  /** Who the plan is for, in one line, for the pricing page. */
  audience: string;
  /** VAT-inclusive price the buyer pays, whole VND. 0 for FREE. */
  priceVnd: number;
  /** Length of one paid period. FREE resets every calendar month (Asia/Ho_Chi_Minh). */
  periodDays: number;
  /** Coach answers per calendar day — stops one burst from eating the whole month. */
  chatPerDay: number;
  /** Coach answers per period. */
  chatPerPeriod: number;
  /** Heavy generations (plans, InBody reading, image analysis) per period. */
  heavyPerPeriod: number;
  /** Roles allowed to buy it. Empty = anyone signed in. */
  purchasableBy: string[];
  /** Ordering when two plans overlap: the higher rank is the one in force. */
  rank: number;
}

export const AI_PLANS: Record<AiTier, AiPlan> = {
  FREE: {
    tier: "FREE",
    name: "Miễn phí",
    audience: "Dùng thử AI Coach",
    priceVnd: 0,
    periodDays: 30,
    chatPerDay: 5,
    chatPerPeriod: 60,
    heavyPerPeriod: 5,
    purchasableBy: [],
    rank: 0,
  },
  VIP: {
    tier: "VIP",
    name: "Gymini VIP",
    audience: "Cho người tập tự quản lý lộ trình",
    priceVnd: 99_000,
    periodDays: 30,
    chatPerDay: 40,
    chatPerPeriod: 300,
    heavyPerPeriod: 30,
    purchasableBy: [],
    rank: 1,
  },
  PT_PRO: {
    tier: "PT_PRO",
    name: "Gymini PT Pro",
    audience: "Cho huấn luyện viên soạn giáo án cho nhiều học viên",
    priceVnd: 399_000,
    periodDays: 30,
    chatPerDay: 120,
    chatPerPeriod: 1_000,
    heavyPerPeriod: 150,
    purchasableBy: ["PT"],
    rank: 2,
  },
};

export const PAID_TIERS: PaidAiTier[] = ["VIP", "PT_PRO"];

/** The per-user daily rate-limit tiers of ai-rate-limiters.ts that a paid plan raises. */
export type DailyRateCapKind = "ask" | "expensive" | "internal";

/**
 * Per-user DAILY rate-limit ceilings (the Bedrock cost guard in middleware/ai-rate-limiters.ts) for a paid
 * plan. FREE users keep the env defaults (AI_ASK_DAILY_MAX 30, AI_EXPENSIVE_DAILY_MAX 10,
 * AI_INTERNAL_DAILY_MAX 40); a paid plan only ever RAISES them (the effective cap is the larger of the two),
 * so the cost guard never blocks what the plan sells:
 *   - ask: at least the plan's chatPerDay (taken from the order snapshot, so a later price/limit change
 *     does not shrink what was bought); the numbers here equal today's chatPerDay.
 *   - expensive: heavy generations have no per-day allowance, only per period; these let a buyer use the
 *     period allowance in a few busy days without one day draining it.
 *   - internal: service-initiated model calls made on the user's behalf, scaled with the plan.
 * The app-wide daily cap (AI_GLOBAL_DAILY_MAX) still applies to everyone.
 */
export const PAID_DAILY_RATE_CAPS: Record<PaidAiTier, Record<DailyRateCapKind, number>> = {
  VIP: { ask: 40, expensive: 15, internal: 60 },
  PT_PRO: { ask: 120, expensive: 50, internal: 160 },
};

export function isPaidTier(value: unknown): value is PaidAiTier {
  return value === "VIP" || value === "PT_PRO";
}

export function canPurchase(tier: PaidAiTier, role: BuyerRole | undefined): boolean {
  const allowed = AI_PLANS[tier].purchasableBy;
  if (allowed.length === 0) return true;
  return allowed.includes(String(role ?? "").trim().toUpperCase());
}

/** The assumptions behind the prices. Exported so the test and the pricing report read the same numbers. */
export const COST_MODEL = {
  usdToVnd: 26_500,
  inputUsdPer1k: 0.0008,
  outputUsdPer1k: 0.0032,
  chat: { inputTokens: 4_500, outputTokens: 500, safetyMargin: 1.25 },
  heavy: { inputTokens: 10_000, outputTokens: 3_000, safetyMargin: 1.2 },
  /** Prices are shown VAT-inclusive; this share of the price is VAT, not revenue. */
  vatRate: 0.1,
  /** Conservative blended gateway fee (VNPay/ZaloPay domestic cards and QR are lower). */
  gatewayFeeRate: 0.025,
  /** Share of the allowance an average subscriber actually uses — for the "expected" margin only. */
  expectedUtilisation: 0.35,
} as const;

export function unitCostVnd(kind: QuotaKind): number {
  const c = COST_MODEL[kind];
  const usd = (c.inputTokens / 1000) * COST_MODEL.inputUsdPer1k + (c.outputTokens / 1000) * COST_MODEL.outputUsdPer1k;
  return Math.ceil(usd * COST_MODEL.usdToVnd * c.safetyMargin);
}

export interface PlanEconomics {
  tier: AiTier;
  priceVnd: number;
  /** What is left of the price after VAT and the gateway fee. */
  netRevenueVnd: number;
  /** AI cost when every unit of the period allowance is used. */
  worstCaseCostVnd: number;
  worstCaseMarginVnd: number;
  expectedCostVnd: number;
  expectedMarginVnd: number;
}

export function planEconomics(tier: AiTier): PlanEconomics {
  const p = AI_PLANS[tier];
  const net = p.priceVnd / (1 + COST_MODEL.vatRate) - p.priceVnd * COST_MODEL.gatewayFeeRate;
  const worst = p.chatPerPeriod * unitCostVnd("chat") + p.heavyPerPeriod * unitCostVnd("heavy");
  const expected = worst * COST_MODEL.expectedUtilisation;
  return {
    tier,
    priceVnd: p.priceVnd,
    netRevenueVnd: Math.round(net),
    worstCaseCostVnd: Math.round(worst),
    worstCaseMarginVnd: Math.round(net - worst),
    expectedCostVnd: Math.round(expected),
    expectedMarginVnd: Math.round(net - expected),
  };
}

export function limitFor(plan: Pick<AiPlan, "chatPerDay" | "chatPerPeriod" | "heavyPerPeriod">, kind: QuotaKind) {
  return kind === "chat"
    ? { perDay: plan.chatPerDay, perPeriod: plan.chatPerPeriod }
    : { perDay: null as number | null, perPeriod: plan.heavyPerPeriod };
}

/** The catalogue as the pricing page shows it — no cost internals. */
export function publicCatalogue(role: BuyerRole | undefined) {
  return (Object.keys(AI_PLANS) as AiTier[]).map((tier) => {
    const p = AI_PLANS[tier];
    return {
      tier,
      name: p.name,
      audience: p.audience,
      priceVnd: p.priceVnd,
      periodDays: p.periodDays,
      chatPerDay: p.chatPerDay,
      chatPerPeriod: p.chatPerPeriod,
      heavyPerPeriod: p.heavyPerPeriod,
      purchasable: tier !== "FREE" && canPurchase(tier as PaidAiTier, role),
      rank: p.rank,
    };
  });
}
