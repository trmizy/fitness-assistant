import { api } from "./api";

/**
 * Gymini AI plans (FREE / VIP / PT Pro) — ai-service /ai/subscription/*.
 * Prices and allowances come from the server; the UI never carries its own copy of them.
 */
export type AiTier = "FREE" | "VIP" | "PT_PRO";
export type PaidAiTier = Exclude<AiTier, "FREE">;

export interface AiPlan {
  tier: AiTier;
  name: string;
  audience: string;
  priceVnd: number;
  periodDays: number;
  chatPerDay: number;
  chatPerPeriod: number;
  heavyPerPeriod: number;
  purchasable: boolean;
  rank: number;
}

export interface AiPlanOrder {
  id: string;
  tier: PaidAiTier;
  planName: string;
  status: "PENDING_PAYMENT" | "ACTIVE" | "CANCELLED";
  priceVnd: number;
  periodDays: number;
  chatPerDay: number;
  chatPerPeriod: number;
  heavyPerPeriod: number;
  periodStart: string | null;
  periodEnd: string | null;
  activatedAt: string | null;
  createdAt: string;
}

export interface AiUsage {
  tier: AiTier;
  /** "off": allowances are not enforced yet; "shadow"/"enforce": they are counted. */
  mode: "off" | "shadow" | "enforce";
  chat: { usedToday: number; perDay: number | null; dayResetsAt: string | null; usedInPeriod: number; perPeriod: number };
  heavy: { usedInPeriod: number; perPeriod: number };
  periodResetsAt: string;
}

export interface MyAiPlan {
  tier: AiTier;
  activeOrder: AiPlanOrder | null;
  upcomingOrders: AiPlanOrder[];
  usage: AiUsage;
}

export interface AiPlanPurchase {
  order: AiPlanOrder;
  payment: { transactionId: string; status: string; redirectUrl: string | null; qrCodeUrl: string | null; provider: string };
}

const unwrap = <T,>(data: any): T => (data?.data ?? data) as T;

export const aiSubscriptionService = {
  plans: async (): Promise<AiPlan[]> => unwrap(await api.get("/ai/subscription/plans").then((r) => r.data)),
  mine: async (): Promise<MyAiPlan> => unwrap(await api.get("/ai/subscription/me").then((r) => r.data)),
  orders: async (): Promise<AiPlanOrder[]> => unwrap(await api.get("/ai/subscription/orders").then((r) => r.data)),
  purchase: async (tier: PaidAiTier, provider: string): Promise<AiPlanPurchase> =>
    unwrap(await api.post("/ai/subscription/purchase", { tier, provider }).then((r) => r.data)),
};

/** React Query keys: always carry the user id as a second lock (the cache is also cleared on login/logout). */
export const aiPlanKeys = {
  all: (userId: string | undefined) => ["ai-plan", userId ?? "anon"] as const,
  plans: (userId: string | undefined) => ["ai-plan", userId ?? "anon", "plans"] as const,
  mine: (userId: string | undefined) => ["ai-plan", userId ?? "anon", "mine"] as const,
  orders: (userId: string | undefined) => ["ai-plan", userId ?? "anon", "orders"] as const,
};
