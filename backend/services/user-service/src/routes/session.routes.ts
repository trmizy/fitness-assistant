import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware";
import { bookingController } from "../controllers/booking.controller";

const router = Router();

// ── Booking ──────────────────────────────────────────────────────────
router.post("/", authMiddleware, bookingController.bookSession as any);
// Nhiều slot (có thể khác ngày) trong một request, được hoặc mất tất cả; cùng quy tắc với đặt một buổi.
router.post("/batch", authMiddleware, bookingController.bookSessionsBatch as any);
router.get("/upcoming", authMiddleware, bookingController.getMyUpcoming as any);
router.get(
  "/pending-confirmation",
  authMiddleware,
  bookingController.listPendingConfirmation as any,
);
// Phía PT: các buổi mà client đã báo PT vắng mặt (no-show).
router.get(
  "/no-show-reports",
  authMiddleware,
  bookingController.listNoShowReportsForPT as any,
);
// PT: các buổi đã kết thúc nhưng vẫn ở CONFIRMED ("Cần chốt buổi"). Khai báo trước "/:id".
router.get(
  "/awaiting-completion",
  authMiddleware,
  bookingController.listAwaitingCompletion as any,
);
router.get(
  "/contract/:contractId",
  authMiddleware,
  bookingController.getContractSessions as any,
);
router.get("/:id", authMiddleware, bookingController.getSessionById as any);

// ── Session actions ──────────────────────────────────────────────────
router.post("/:id/join", authMiddleware, bookingController.joinSession as any);
router.patch(
  "/:id/confirm",
  authMiddleware,
  bookingController.confirmSession as any,
);
router.patch(
  "/:id/complete",
  authMiddleware,
  bookingController.completeSession as any,
);
router.patch(
  "/:id/cancel",
  authMiddleware,
  bookingController.cancelSession as any,
);
router.patch(
  "/:id/no-show",
  authMiddleware,
  bookingController.markNoShow as any,
);
// Client chốt buổi do PT báo cáo. Là POST (không phải PATCH /:id/confirm của PT, vốn là bước "PT nhận lịch đặt" khác): cùng đường dẫn,
// khác người thực hiện và khác thời điểm trong vòng đời.
router.post(
  "/:id/confirm",
  authMiddleware,
  bookingController.clientConfirmSession as any,
);
router.post(
  "/:id/dispute",
  authMiddleware,
  bookingController.disputeSession as any,
);
// Client báo PT không đến, và phản hồi của PT cho việc đó.
router.post(
  "/:id/report-no-show",
  authMiddleware,
  bookingController.reportPtNoShow as any,
);
router.post(
  "/:id/respond-no-show",
  authMiddleware,
  bookingController.respondToNoShowReport as any,
);
router.post(
  "/:id/review",
  authMiddleware,
  bookingController.reviewSession as any,
);
// Chiều ngược của route ở trên: PT đánh giá client thay vì client đánh giá PT.
router.post(
  "/:id/review-client",
  authMiddleware,
  bookingController.reviewClient as any,
);
router.post(
  "/:id/reschedule",
  authMiddleware,
  bookingController.requestReschedule as any,
);
// Route này xử lý trả lời một yêu cầu dời lịch (ở đây dùng id của yêu cầu dời lịch).
router.post(
  "/reschedules/:id/respond",
  authMiddleware,
  bookingController.respondToReschedule as any,
);

// Người đề xuất tự rút đề xuất của mình.
router.delete(
  "/reschedules/:id",
  authMiddleware,
  bookingController.cancelReschedule as any,
);

// Toàn bộ lịch sử đề xuất của một buổi: ai dời, khi nào, vì sao.
router.get(
  "/:id/reschedule-history",
  authMiddleware,
  bookingController.rescheduleHistory as any,
);

export default router;
