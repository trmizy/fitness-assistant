import type { Request, Response, NextFunction, RequestHandler } from "express";
import { logger } from "@gym-coach/shared";
import { AiQuotaExceededError } from "../errors/api-error";
import { aiSubscriptionService } from "../subscription/ai-subscription.service";
import type { ConsumeResult } from "../subscription/ai-quota";
import type { QuotaKind } from "../subscription/ai-plans";

/**
 * Takes one unit of the caller's AI allowance, or throws AiQuotaExceededError (402) when it is used up.
 * Fails OPEN on a store error: the allowance is a commercial limit, the per-minute rate limiters remain
 * the cost/safety bound (see subscription/ai-quota.ts). Returns the buckets taken, for `release`.
 */
export async function chargeQuotaOrThrow(userId: string, role: string | undefined, kind: QuotaKind): Promise<string[]> {
  let result: ConsumeResult;
  try {
    result = await aiSubscriptionService.consume({ userId, role, kind });
  } catch (err) {
    logger.error({ err: (err as Error).message, userId, kind }, "[ai-quota] allowance store unavailable — allowing (fail-open)");
    return [];
  }
  if (!result.allowed) throw new AiQuotaExceededError(result.denial);
  return result.consumed;
}

/**
 * Route guard for a billable model route. Mount AFTER requireAuth and the route's rate limiter
 * (req.context.userId is only trustworthy after requireAuth; a rate-limited request must not spend a unit).
 * If the request then fails (status >= 400), the unit is given back — a validation error or a model
 * outage does not cost the user part of their allowance.
 */
export function aiQuota(kind: QuotaKind): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.context?.userId;
    if (!userId) {
      next();
      return;
    }
    try {
      const consumed = await chargeQuotaOrThrow(userId, req.context?.role, kind);
      if (consumed.length > 0) {
        res.on("finish", () => {
          if (res.statusCode >= 400) void aiSubscriptionService.release(userId, consumed);
        });
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
