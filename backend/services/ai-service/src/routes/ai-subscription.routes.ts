import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { formatSuccessResponse, ApiError } from "../errors/api-error";
import { aiSubscriptionService } from "../subscription/ai-subscription.service";

/**
 * Gymini AI plans — mounted at /ai/subscription (behind ai.routes' requireAuth, so req.context.userId
 * and req.context.role come from the verified identity; a body userId is never read).
 *
 *   GET  /ai/subscription/plans     catalogue + whether the caller may buy each plan
 *   GET  /ai/subscription/me        plan in force, paid renewals, allowance used
 *   GET  /ai/subscription/orders    the caller's paid orders
 *   POST /ai/subscription/purchase  { tier, provider? } -> { order, payment } (redirect to the gateway)
 */
const router = Router();

/** Same heuristics as personalized-service.controller.ts: picks the return URL only, never trusted. */
function detectPlatform(req: Request): "web" | "mobile" {
  return req.headers.origin === "http://localhost" ? "mobile" : "web";
}
function publicBaseUrl(req: Request): string | undefined {
  const h = req.headers["x-public-base-url"];
  return typeof h === "string" ? h : undefined;
}

const purchaseSchema = z.object({
  tier: z.enum(["VIP", "PT_PRO"]),
  provider: z.enum(["VNPAY", "ZALOPAY"]).optional(),
});

const wrap =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };

router.get(
  "/plans",
  wrap(async (req, res) => {
    res.json(formatSuccessResponse(aiSubscriptionService.catalogue(req.context.role)));
  }),
);

router.get(
  "/me",
  wrap(async (req, res) => {
    res.json(formatSuccessResponse(await aiSubscriptionService.getMine(req.context.userId)));
  }),
);

router.get(
  "/orders",
  wrap(async (req, res) => {
    res.json(formatSuccessResponse(await aiSubscriptionService.listOrders(req.context.userId)));
  }),
);

router.post(
  "/purchase",
  wrap(async (req, res) => {
    const parsed = purchaseSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new ApiError("VALIDATION_ERROR", "Invalid plan or payment method", 400);
    const result = await aiSubscriptionService.purchase({
      userId: req.context.userId,
      role: req.context.role,
      tier: parsed.data.tier,
      provider: parsed.data.provider,
      platform: detectPlatform(req),
      returnBaseUrl: publicBaseUrl(req),
    });
    res.status(201).json(formatSuccessResponse(result));
  }),
);

export default router;
