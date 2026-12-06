import { Router, type RequestHandler } from "express";
import {
  authMiddleware,
  type AuthRequest,
} from "../middleware/auth.middleware";
import { callController } from "../controllers/call.controller";

const router: Router = Router();

// Bọc handler async để lỗi ném ra được chuyển sang error handler của Express
const wrapAuthHandler =
  (
    handler: (
      req: AuthRequest,
      res: Parameters<RequestHandler>[1],
    ) => Promise<unknown>,
  ): RequestHandler =>
  async (req, res, next) => {
    try {
      await handler(req as AuthRequest, res);
    } catch (error) {
      next(error);
    }
  };

// REST báo hiệu cuộc gọi video/thoại. Media WebRTC và sự kiện đổ chuông vẫn đi qua Socket.IO; các
// endpoint này lưu bản ghi CallSession và chạy cổng chính sách (thuộc cuộc trò chuyện, hoặc buổi tập online đã xác nhận).
// Tất cả đều cần đăng nhập.
router.post(
  "/",
  authMiddleware as RequestHandler,
  wrapAuthHandler(callController.create),
);
router.patch(
  "/:id/accept",
  authMiddleware as RequestHandler,
  wrapAuthHandler(callController.accept),
);
router.patch(
  "/:id/end",
  authMiddleware as RequestHandler,
  wrapAuthHandler(callController.end),
);

export default router;
