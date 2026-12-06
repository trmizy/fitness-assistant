import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware";
import { chatController } from "../controllers/chat.controller";

const router: Router = Router();

// Mọi route chat đều cần đăng nhập
router.post(
  "/conversations/direct",
  authMiddleware,
  chatController.createDirectConversation as any,
);
router.get(
  "/conversations",
  authMiddleware,
  chatController.listConversations as any,
);
router.get(
  "/conversations/:id/messages",
  authMiddleware,
  chatController.getMessages as any,
);
router.post(
  "/conversations/:id/messages",
  authMiddleware,
  chatController.sendMessage as any,
);
// Đánh dấu đã đọc mọi tin chưa đọc của người khác trong cuộc trò chuyện cho user đang gọi (dùng cột Message.readAt có sẵn).
router.patch(
  "/conversations/:id/read",
  authMiddleware,
  chatController.markRead as any,
);

export default router;
