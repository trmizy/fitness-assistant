import { Router } from "express";
import { aiQuota } from "../middleware/ai-quota.middleware";
import { marketplaceController } from "../controllers/marketplace.controller";
import { requireAuth } from "../middleware/auth.middleware";
import { expensiveRateLimiter } from "../middleware/ai-rate-limiters";

const router = Router();

router.use(requireAuth);

// Lưu ý: route có tên cố định phải khai báo TRƯỚC /:id để không bị route động che.
router.get("/plans/mine", marketplaceController.listMine);
router.get("/plans", marketplaceController.browse);
router.post("/plans", marketplaceController.publish);
router.get("/plans/:id", marketplaceController.getDetail);
router.delete("/plans/:id", marketplaceController.withdraw);
router.post("/plans/:id/reviews", marketplaceController.submitReview);

// Phase 8 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md: versioning + adopt
router.post("/plans/:id/republish", marketplaceController.republish);
router.get("/plans/:id/versions", marketplaceController.getVersionHistory);
router.post("/plans/:id/adopt", marketplaceController.adopt);
// Quyền sở hữu của publisher được kiểm trong service (marketplace.service.ts); route này bổ sung ngân sách
// chi phí model còn thiếu: mỗi request một lần gọi LLM, dùng chung bucket "ai-expensive".
router.post("/plans/:id/improvement-suggestions", expensiveRateLimiter, aiQuota("heavy"), marketplaceController.generateImprovementSuggestions);
router.get("/plans/:id/improvement-suggestions", marketplaceController.listImprovementSuggestions);

// Lưu ý: route có tên cố định phải khai báo TRƯỚC /:id để không bị route động che.
router.get("/packages/mine", marketplaceController.listMyPackages);
router.get("/packages/purchases/mine", marketplaceController.listMyPurchases);
router.get("/packages", marketplaceController.browsePackages);
router.post("/packages", marketplaceController.createPackage);
router.post("/packages/:id/archive", marketplaceController.archivePackage);
router.post("/packages/:id/purchase", marketplaceController.purchasePackage);

export default router;
