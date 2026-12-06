import dotenv from "dotenv";
dotenv.config();

import { createServer } from "http";
import app from "./app";
import { logger } from "@gym-coach/shared";
import { initializeSocketServer } from "./socket";
import { chatSocketProxy } from "./routes/proxy.routes";
import { initPartnerApplicationRateLimit } from "./middleware/partnerApplicationRateLimit.middleware";

const PORT = process.env.PORT || 3000;
const server = createServer(app);

const io = initializeSocketServer(server);

// Socket.IO của chat được proxy ở "/chat-socket.io" (xem proxy.routes.ts). Middleware Express chỉ
// thấy request HTTP thường, còn handshake WebSocket là sự kiện "upgrade" trên server thô nên phải
// chuyển tiếp thủ công ở đây; thiếu đoạn này client âm thầm rớt xuống HTTP long-polling. Kiểm tra
// path để không đụng vào Socket.IO riêng của gateway (xử lý upgrade "/socket.io").
server.on("upgrade", (req, socket, head) => {
  if (req.url?.startsWith("/chat-socket.io")) {
    // http-proxy-middleware khai báo kiểu `upgrade` theo Request của Express, còn sự kiện "upgrade"
    // thô đưa IncomingMessage thường; proxy chỉ đọc url/headers nên ép kiểu là an toàn.
    chatSocketProxy.upgrade?.(req as never, socket as never, head);
  }
});

// Production phải có store chia sẻ cho limiter theo IP của luồng đối tác (RATE_LIMIT_REQUIRE_SHARED=true
// → từ chối khởi động nếu thiếu Redis) — xem GYM_PARTNER_SECURITY_MODEL.md §5.
initPartnerApplicationRateLimit()
  .then(() => {
    server.listen(PORT, () => {
      logger.info(`API Gateway listening on port ${PORT}`);
      logger.info(
        `Auth Service: ${process.env.AUTH_SERVICE_URL || "http://localhost:3001"}`,
      );
      logger.info(
        `Fitness Service: ${process.env.FITNESS_SERVICE_URL || "http://localhost:3002"}`,
      );
      logger.info(
        `AI Service: ${process.env.AI_SERVICE_URL || "http://localhost:3003"}`,
      );
    });
  })
  .catch((err) => {
    logger.error({ err }, "Gateway refused to start");
    process.exit(1);
  });

process.on("SIGTERM", () => {
  logger.info("SIGTERM received, shutting down gracefully");
  io.close();
  // Ngừng nhận kết nối mới, để các request đang proxy (kể cả stream SSE dài) chạy xong rồi mới thoát.
  server.close(() => {
    logger.info("Gateway HTTP server closed");
    process.exit(0);
  });
  // Quá 10 giây mà close() chưa xong (vd stream SSE bị kẹt) thì ép thoát với mã 1.
  setTimeout(() => {
    logger.warn("Forceful shutdown after 10s drain timeout");
    process.exit(1);
  }, 10000).unref();
});
