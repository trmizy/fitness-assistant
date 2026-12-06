import { Router, Request, Response } from "express";
import { authMiddleware } from "../middleware/auth.middleware";
import { contractController } from "../controllers/contract.controller";
import contractReadRoutes from "./contract-read.routes";

const router = Router();

/**
 * Khoá một route không còn nơi nào gọi trong monorepo (frontend/web, các service backend, scripts; danh sách đã rà ở đầu
 * legacy-contract-endpoints.test.ts), nhưng chưa xoá code controller/service phía sau. Trả 410 Gone chứ không phải 404, để nếu
 * vẫn còn caller nào đó thì biết rõ endpoint bị gỡ có chủ đích chứ không phải gõ nhầm URL.
 */
function gone(newPath: string) {
  return (_req: Request, res: Response) => {
    res.status(410).json({
      error: "GONE",
      message: `This endpoint was retired (money-flow redesign plan 2.3) — use ${newPath} instead.`,
    });
  };
}

// ── Luồng yêu cầu hợp đồng: client gửi yêu cầu, PT chấp nhận/từ chối, hai bên có thể huỷ. Mọi route đi qua authMiddleware ──
router.post(
  "/request",
  authMiddleware,
  contractController.requestContract as any,
);
router.patch(
  "/:id/accept",
  authMiddleware,
  contractController.acceptContract as any,
);
router.patch(
  "/:id/reject",
  authMiddleware,
  contractController.rejectContract as any,
);
router.patch(
  "/:id/cancel",
  authMiddleware,
  contractController.cancelContract as any,
);

// ── Các route chỉ đọc: GET /gym-options, GET /:id/checkout-context (phải khai báo trước /:id) ──
router.use(contractReadRoutes);

// ── Kiểm tra quan hệ giữa hai user (để cấp quyền gọi) ─────────────────────
router.get(
  "/check-relationship",
  authMiddleware,
  contractController.checkRelationship as any,
);

// ── Thu nhập của PT ───────────────────────────────────────────────────
router.get(
  "/pt/earnings",
  authMiddleware,
  contractController.getEarnings as any,
);

// ── Route phía PT ──────────────────────────────────────────────────
// Đã gỡ: không còn caller nào; luồng bên PT giờ hoàn toàn là POST /contracts/request (client gửi yêu cầu).
// contractController.create/contractService.create vẫn còn nhưng không route nào dùng, chờ đợt dọn dẹp sau.
router.post("/", authMiddleware, gone("POST /contracts/request"));
router.get("/pt", authMiddleware, contractController.getByPT as any);

// ── Route phía client ──────────────────────────────────────────────
router.get("/client", authMiddleware, contractController.getByClient as any);

// ── PDF (phải đứng trước /:id để không bị route /:id bắt mất) ───
router.get(
  "/:id/pdf",
  authMiddleware,
  contractController.getContractPdf as any,
);

// ── Route dùng chung; quyền xem (chỉ hai bên hoặc ADMIN) được kiểm trong controller ──
router.get("/:id", authMiddleware, contractController.getById as any);
// Đã gỡ: mỗi bước chuyển trạng thái giờ có endpoint riêng (accept/reject/cancel/terminate), mỗi cái kiểm tra riêng theo lý do
// mà một endpoint "đặt trạng thái tuỳ ý" không ép được.
router.patch("/:id/status", authMiddleware, gone("PATCH /:id/accept, /:id/reject, /:id/cancel, or POST /:id/terminate"));
// Đã gỡ, không có route thay thế: sửa mô tả/ghi chú/điều khoản của hợp đồng sau khi tạo hiện không có giao diện nào dùng.
router.put("/:id", authMiddleware, gone("no replacement — contract details are not editable after creation"));
// Đã gỡ, và là route NGUY HIỂM NHẤT trong nhóm này: nó tăng thẳng usedSessions, bỏ qua toàn bộ vòng đời buổi tập (đặt lịch,
// PT/client xác nhận, giải ngân). Luồng đúng là POST /sessions để đặt, rồi POST /sessions/:id/confirm.
router.post("/:id/session", authMiddleware, gone("POST /sessions, then POST /sessions/:id/confirm"));

// Client thanh toán hợp đồng đang PENDING_PAYMENT (hợp đồng chỉ ACTIVE khi cổng thanh toán xác nhận, không phải ở route này)
router.post("/:id/pay", authMiddleware, contractController.pay as any);
// PT gửi nhận xét cho client: chỉ PT của hợp đồng, được ép ở service (contractService.sendFeedback trả 403 nếu ptUserId không khớp).
router.post("/:id/feedback", authMiddleware, contractController.sendFeedback as any);

// Bảng tiền của hợp đồng: đã giải ngân bao nhiêu, còn chờ bao nhiêu, và client sẽ nhận lại bao nhiêu nếu huỷ ngay bây giờ.
// Chỉ đọc, hai bên của hợp đồng (và ADMIN) xem được.
router.get(
  "/:id/money-breakdown",
  authMiddleware,
  contractController.moneyBreakdown as any,
);

// Kết thúc hợp đồng và tất toán cho các bên. Lý do quyết định công thức hoàn tiền nên bắt buộc và được kiểm ở server
// (controller giới hạn lý do nào mỗi vai trò được chọn).
router.post(
  "/:id/terminate",
  authMiddleware,
  contractController.terminate as any,
);

export default router;
