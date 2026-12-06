import { Router } from "express";
import { marketplaceController } from "../controllers/marketplace.controller";
import { requireAuth } from "../middleware/auth.middleware";
import { requireRole } from "../middleware/requireRole.middleware";

const router = Router();

// Mount dưới /admin/ai/marketplace: dùng lại cổng proxy "/admin/ai" chỉ cho ADMIN của API gateway nên không
// cần route gateway riêng. requireRole là phòng thủ bổ sung, không thay thế; xem comment tương tự trong
// admin.routes.ts (audit triển khai AWS, mục 17).
router.use(requireAuth);
router.use(requireRole(["ADMIN"]));

router.get("/plans", marketplaceController.listForModeration);
router.delete("/plans/:id", marketplaceController.adminDeleteApproved);
router.post("/plans/:id/review/:action", marketplaceController.reviewAction);

export default router;
