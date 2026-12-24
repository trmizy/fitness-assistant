import { logger } from "@gym-coach/shared";
import { AI_PLANS, type AiTier, type QuotaKind, limitFor } from "./ai-plans";

/**
 * Per-user AI allowance (FREE / VIP / PT Pro), enforced in front of every billable model route.
 *
 * This is a COMMERCIAL limit, not a safety control: the per-minute rate limiters in
 * middleware/ai-rate-limiters.ts still bound cost when this is off or its store is down. So, unlike
 * those limiters (fail-closed), a store failure here fails OPEN with an error log — an outage of the
 * counter table must not take AI away from people who paid for it.
 *
 * Mode (AI_QUOTA_MODE):
 *   off     (default) — nothing is read or written; behaviour is exactly what it was before plans.
 *   shadow  — counters are written and would-be refusals logged, nobody is refused. Use it to see
 *             real usage against the allowances before switching on.
 *   enforce — over-allowance requests get 402 AI_QUOTA_EXCEEDED.
 */

export type QuotaMode = "off" | "shadow" | "enforce";

export function quotaMode(env: NodeJS.ProcessEnv = process.env): QuotaMode {
  const v = String(env.AI_QUOTA_MODE ?? "").trim().toLowerCase();
  return v === "shadow" || v === "enforce" ? v : "off";
}

/** Roles that are never metered (operators testing the product). */
const UNMETERED_ROLES = new Set(["ADMIN"]);

export interface ActiveOrder {
  id: string;
  tier: Exclude<AiTier, "FREE">;
  chatPerDay: number;
  chatPerPeriod: number;
  heavyPerPeriod: number;
  periodStart: Date;
  periodEnd: Date;
}

export interface UsageStore {
  /** +1 unless the counter is already at `limit`; returns the new count, or null when refused. Atomic. */
  tryIncrement(userId: string, bucket: string, limit: number): Promise<number | null>;
  /** +1 unconditionally (shadow mode); returns the new count. */
  increment(userId: string, bucket: string): Promise<number>;
  /** −1, never below 0. Used to give a unit back when the request it paid for failed. */
  decrement(userId: string, bucket: string): Promise<void>;
  read(userId: string, buckets: string[]): Promise<Record<string, number>>;
}

export interface EntitlementSource {
  /** The paid order in force at `now` (highest tier wins when two overlap), or null for FREE. */
  activeOrder(userId: string, now: Date): Promise<ActiveOrder | null>;
}

// ── Calendar (Asia/Ho_Chi_Minh, UTC+7, no DST) ─────────────────────────────
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

export function vnDayKey(now: Date): string {
  return new Date(now.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10);
}
export function vnMonthKey(now: Date): string {
  return new Date(now.getTime() + VN_OFFSET_MS).toISOString().slice(0, 7);
}
export function nextVnMidnight(now: Date): Date {
  const local = new Date(now.getTime() + VN_OFFSET_MS);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1) - VN_OFFSET_MS);
}
export function nextVnMonthStart(now: Date): Date {
  const local = new Date(now.getTime() + VN_OFFSET_MS);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1) - VN_OFFSET_MS);
}

export interface Allowance {
  tier: AiTier;
  orderId: string | null;
  perDay: number | null;
  perPeriod: number;
  dayBucket: string | null;
  periodBucket: string;
  dayResetsAt: Date | null;
  periodResetsAt: Date;
}

/** Which buckets and limits apply to `kind` for this user right now. */
export function allowanceFor(kind: QuotaKind, order: ActiveOrder | null, now: Date): Allowance {
  const plan = order ?? { ...AI_PLANS.FREE };
  const { perDay, perPeriod } = limitFor(plan, kind);
  const periodBucket = order ? `${kind}:order:${order.id}` : `${kind}:free:${vnMonthKey(now)}`;
  return {
    tier: order ? order.tier : "FREE",
    orderId: order?.id ?? null,
    perDay,
    perPeriod,
    dayBucket: perDay == null ? null : `${kind}:day:${vnDayKey(now)}`,
    periodBucket,
    dayResetsAt: perDay == null ? null : nextVnMidnight(now),
    periodResetsAt: order ? order.periodEnd : nextVnMonthStart(now),
  };
}

export interface QuotaDenial {
  kind: QuotaKind;
  scope: "day" | "period";
  tier: AiTier;
  limit: number;
  resetsAt: string;
}

export type ConsumeResult =
  | { allowed: true; consumed: string[]; shadowDenial?: QuotaDenial }
  | { allowed: false; denial: QuotaDenial };

export interface QuotaDeps {
  store: UsageStore;
  entitlements: EntitlementSource;
  mode?: QuotaMode;
  now?: () => Date;
}

/**
 * Takes one unit of `kind` for `userId`. The day bucket is taken first, then the period bucket; if the
 * period refuses, the day unit is given back, so a refused request never costs anything.
 * `consumed` lists the buckets actually incremented — hand it to `release` if the request then fails.
 */
export async function consumeQuota(
  deps: QuotaDeps,
  params: { userId: string; role?: string; kind: QuotaKind },
): Promise<ConsumeResult> {
  const mode = deps.mode ?? quotaMode();
  if (mode === "off") return { allowed: true, consumed: [] };
  if (UNMETERED_ROLES.has(String(params.role ?? "").trim().toUpperCase())) return { allowed: true, consumed: [] };

  const now = (deps.now ?? (() => new Date()))();
  const order = await deps.entitlements.activeOrder(params.userId, now);
  const a = allowanceFor(params.kind, order, now);
  const denial = (scope: "day" | "period"): QuotaDenial => ({
    kind: params.kind,
    scope,
    tier: a.tier,
    limit: scope === "day" ? a.perDay! : a.perPeriod,
    resetsAt: (scope === "day" ? a.dayResetsAt! : a.periodResetsAt).toISOString(),
  });

  if (mode === "shadow") {
    const consumed: string[] = [];
    let shadowDenial: QuotaDenial | undefined;
    if (a.dayBucket) {
      const n = await deps.store.increment(params.userId, a.dayBucket);
      consumed.push(a.dayBucket);
      if (n > a.perDay!) shadowDenial = denial("day");
    }
    const n = await deps.store.increment(params.userId, a.periodBucket);
    consumed.push(a.periodBucket);
    if (!shadowDenial && n > a.perPeriod) shadowDenial = denial("period");
    if (shadowDenial) logger.info({ userId: params.userId, ...shadowDenial }, "[ai-quota] shadow: would refuse");
    return { allowed: true, consumed, shadowDenial };
  }

  const consumed: string[] = [];
  if (a.dayBucket) {
    const n = a.perDay! > 0 ? await deps.store.tryIncrement(params.userId, a.dayBucket, a.perDay!) : null;
    if (n == null) return { allowed: false, denial: denial("day") };
    consumed.push(a.dayBucket);
  }
  const n = a.perPeriod > 0 ? await deps.store.tryIncrement(params.userId, a.periodBucket, a.perPeriod) : null;
  if (n == null) {
    await release(deps, params.userId, consumed);
    return { allowed: false, denial: denial("period") };
  }
  consumed.push(a.periodBucket);
  return { allowed: true, consumed };
}

/** Gives back units taken by consumeQuota (the request they paid for failed). Never throws. */
export async function release(deps: Pick<QuotaDeps, "store">, userId: string, buckets: string[]): Promise<void> {
  for (const b of buckets) {
    try {
      await deps.store.decrement(userId, b);
    } catch (err) {
      logger.warn({ err: (err as Error).message, userId, bucket: b }, "[ai-quota] could not give a unit back");
    }
  }
}

export interface UsageSummary {
  tier: AiTier;
  mode: QuotaMode;
  chat: { usedToday: number; perDay: number | null; dayResetsAt: string | null; usedInPeriod: number; perPeriod: number };
  heavy: { usedInPeriod: number; perPeriod: number };
  periodResetsAt: string;
}

/** What the plan page shows: allowance and what is used of it. Reads only. */
export async function usageSummary(deps: QuotaDeps, userId: string): Promise<UsageSummary> {
  const now = (deps.now ?? (() => new Date()))();
  const order = await deps.entitlements.activeOrder(userId, now);
  const chat = allowanceFor("chat", order, now);
  const heavy = allowanceFor("heavy", order, now);
  const buckets = [chat.periodBucket, heavy.periodBucket, ...(chat.dayBucket ? [chat.dayBucket] : [])];
  const counts = await deps.store.read(userId, buckets);
  return {
    tier: chat.tier,
    mode: deps.mode ?? quotaMode(),
    chat: {
      usedToday: chat.dayBucket ? counts[chat.dayBucket] ?? 0 : 0,
      perDay: chat.perDay,
      dayResetsAt: chat.dayResetsAt?.toISOString() ?? null,
      usedInPeriod: counts[chat.periodBucket] ?? 0,
      perPeriod: chat.perPeriod,
    },
    heavy: { usedInPeriod: counts[heavy.periodBucket] ?? 0, perPeriod: heavy.perPeriod },
    periodResetsAt: chat.periodResetsAt.toISOString(),
  };
}
