import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware";
import { roleMiddleware } from "../middleware/role.middleware";
import { availabilityController } from "../controllers/availability.controller";

const router = Router();

// PT/Admin đọc lịch rảnh của chính mình.
router.get(
  "/me",
  authMiddleware,
  availabilityController.getMyAvailability as any,
);

// Chỉ PT (hoặc ADMIN ghi đè) mới sửa được lịch phía PT: client KHÔNG được PUT /availability/me để lặng lẽ đặt slot của người khác.
router.put(
  "/me",
  authMiddleware,
  roleMiddleware(["PT", "ADMIN"]),
  availabilityController.setAvailability as any,
);

router.get(
  "/me/exceptions",
  authMiddleware,
  availabilityController.getExceptions as any,
);
router.post(
  "/me/exceptions",
  authMiddleware,
  roleMiddleware(["PT", "ADMIN"]),
  availabilityController.addException as any,
);
// Lịch listing: chỉ dừng nhận lịch đặt mới; buổi của client đã đặt không bao giờ bị huỷ ở đây.
router.post(
  "/me/planning-exceptions",
  authMiddleware,
  roleMiddleware(["PT", "ADMIN"]),
  availabilityController.addPlanningException as any,
);
router.delete(
  "/me/exceptions/:id",
  authMiddleware,
  roleMiddleware(["PT", "ADMIN"]),
  availabilityController.removeException as any,
);

// Công khai: client cần đọc lịch rảnh của PT để đặt lịch (không cần vai trò đặc biệt).
router.get("/:ptUserId", availabilityController.getAvailability as any);
router.get("/:ptUserId/slots", availabilityController.getAvailableSlots as any);

export default router;
