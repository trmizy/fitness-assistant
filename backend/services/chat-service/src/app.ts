import express, { Express, Request, Response, NextFunction } from "express";
import helmet from "helmet";
import cors from "cors";
import { logger, register, metricsMiddleware, sanitizeUrlForLog } from "@gym-coach/shared";
import chatRoutes from "./routes/chat.routes";
import callRoutes from "./routes/call.routes";
import { getIo, disconnectUserSockets } from "./socket/index";
import { z } from "zod";
import { callService } from "./services/call.service";
import { chatService } from "./services/chat.service";
import { createInternalEvidenceRoutes } from "./routes/internal-evidence.routes";
import { internalEvidenceRepository } from "./repositories/internal-evidence.repository";

const connectContractSchema = z.object({
  ptUserId: z.string().uuid(),
  clientUserId: z.string().uuid(),
  contractId: z.string().min(1).max(128),
  packageName: z.string().max(200).nullish(),
});

const app: Express = express();

// user-service (bên gọi) gửi INTERNAL_API_SECRET || INTERNAL_SERVICE_SECRET (xem notification.service.ts /
// open-room-call.service.ts bên đó), nên ở đây chấp nhận cả hai: local dev (hai biến có giá trị thật khác nhau,
// chỉ INTERNAL_API_SECRET là cái hai phía luôn thống nhất) và Lambda (chỉ đặt INTERNAL_SERVICE_SECRET) đều xác
// thực được. Đã sửa lỗi 401 thật ở /internal/calls/end-by-session làm dòng CallSession còn mở sau khi PT hoàn
// thành buổi, gây báo "You are already in a call".
const ACCEPTED_INTERNAL_SECRETS = [
  process.env.INTERNAL_API_SECRET,
  process.env.INTERNAL_SERVICE_SECRET,
].filter((s): s is string => Boolean(s));

// Chỉ nhận secret khác rỗng và khớp một trong các secret đã cấu hình (so sánh bằng includes)
function isValidInternalSecret(secret: unknown): boolean {
  return (
    typeof secret === "string" &&
    secret.length > 0 &&
    ACCEPTED_INTERNAL_SECRETS.includes(secret)
  );
}

app.use(helmet());
// Local dev/docker-compose không dùng CORS ở đây: service chỉ được gọi qua proxy Express của backend/gateway,
// nơi đã đặt header CORS theo origin trên response; thêm một bộ thứ hai ở đây (dù cùng giá trị origin) có thể khiến
// trình duyệt thấy hai header Access-Control-Allow-Origin trên cùng response và từ chối hẳn.
//
// Trên AWS, REST của chat nằm thẳng sau ALB riêng (xem docs/CHAT_SERVICE_AWS_DEPLOYMENT_PLAN.md), không có proxy
// Express gateway phía trước nên không ai khác đặt header đó, và trình duyệt chặn mọi lời gọi REST khác origin nếu
// thiếu. `ENABLE_REST_CORS` là cờ riêng, cố ý tách khỏi `CORS_ORIGIN` (Socket.IO bên dưới đã dùng), để bật
// là lựa chọn rõ ràng chỉ cho AWS, mặc định không đổi gì ở local dev/docker-compose.
if (process.env.ENABLE_REST_CORS === "true") {
  app.use(cors({ origin: process.env.CORS_ORIGIN || "http://localhost:5173", credentials: true }));
}
app.use(express.json());
app.use(metricsMiddleware());

// Ghi log request (path đã lọc phần nhạy cảm bằng sanitizeUrlForLog)
app.use((req: Request, _res: Response, next: NextFunction) => {
  logger.info({ method: req.method, path: sanitizeUrlForLog(req.path), ip: req.ip });
  next();
});

app.get("/health", (_req, res) => {
  res.json({
    status: "healthy",
    service: "chat-service",
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

app.get("/metrics", async (_req, res) => {
  res.set("Content-Type", register.contentType);
  res.end(await register.metrics());
});

app.use("/chat", chatRoutes);
// REST báo hiệu cho cuộc gọi video/thoại; gắn dưới cùng tiền tố /chat để proxy /chat của gateway bắt luôn.
app.use("/chat/calls", callRoutes);

// Đẩy thông báo nội bộ qua socket, xác thực bằng secret dùng chung (chỉ gọi trong mạng nội bộ Docker).
// adminBroadcast gửi vào room admin:notifications, còn không thì gửi cho room của userId.
app.post("/internal/push-notification", (req: Request, res: Response): void => {
  const secret = req.headers["x-internal-secret"];
  if (!isValidInternalSecret(secret)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const io = getIo();
  if (!io) {
    res.status(503).json({ error: "Socket not ready" });
    return;
  }

  const { userId, adminBroadcast, notification } = req.body;
  if (!notification) {
    res.status(400).json({ error: "Missing notification" });
    return;
  }

  if (adminBroadcast) {
    io.to("admin:notifications").emit("notification:new", notification);
  } else if (userId) {
    io.to(`user:${userId}`).emit("notification:new", notification);
  } else {
    res.status(400).json({ error: "Missing userId or adminBroadcast" });
    return;
  }

  res.json({ ok: true });
  return;
});

// Buổi open-room: ép kết thúc dòng CallSession còn sót khi sweep của user-service đã xử lý xong buổi tập
// tương ứng (xem comment của endCallsForCoachingSession trong call.service.ts). Bên gọi làm theo kiểu cố gắng, không chờ kết quả.
app.post("/internal/calls/end-by-session", async (req: Request, res: Response): Promise<void> => {
  const secret = req.headers["x-internal-secret"];
  if (!isValidInternalSecret(secret)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const { coachingSessionId, reason } = req.body;
  if (!coachingSessionId) {
    res.status(400).json({ error: "Missing coachingSessionId" });
    return;
  }

  try {
    await callService.endCallsForCoachingSession(coachingSessionId, reason || "session_window_closed");
    res.json({ ok: true });
  } catch (err: any) {
    logger.error({ error: err.message, coachingSessionId }, "end-by-session failed");
    res.status(500).json({ error: "Failed to end call" });
  }
});

// Kích hoạt hợp đồng (user-service gọi sau khi client thanh toán): bảo đảm PT và client có chung một cuộc trò chuyện 1-1
// và đăng một dòng hệ thống "đã kết nối qua hợp đồng". Idempotent (xem chatService.connectContractParties); bên gọi
// làm theo kiểu cố gắng, chat-service không liên lạc được thì không chặn việc kích hoạt, nút "Nhắn tin" của PT
// (POST /chat/conversations/direct, tạo nếu chưa có) bù lại sau.
app.post("/internal/contracts/connect", async (req: Request, res: Response): Promise<void> => {
  if (!isValidInternalSecret(req.headers["x-internal-secret"])) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const parsed = connectContractSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "ptUserId, clientUserId and contractId are required" });
    return;
  }
  try {
    res.json({ data: await chatService.connectContractParties(parsed.data) });
  } catch (err: any) {
    logger.error({ error: err.message, contractId: parsed.data.contractId }, "contract connect failed");
    res.status(err.statusCode || 500).json({ error: err.message || "Failed to connect contract parties" });
  }
});

// Khoá tài khoản: ngắt mọi socket chat/call đang mở của một user. Socket chỉ xác thực lúc handshake, nên không ngắt thì
// kết nối đang mở của tài khoản bị khoá vẫn còn. Gateway gọi khi admin khoá tài khoản; kết nối lại sẽ chạy lại
// handshake và bị auth-service từ chối.
app.post("/internal/users/:userId/disconnect", (req: Request, res: Response): void => {
  if (!isValidInternalSecret(req.headers["x-internal-secret"])) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const userId = String(req.params.userId || "");
  if (!userId || userId.length > 128) {
    res.status(400).json({ error: "Missing userId" });
    return;
  }
  const done = disconnectUserSockets(getIo(), userId);
  res.status(done ? 200 : 503).json(done ? { ok: true } : { error: "Socket not ready" });
});

// Bằng chứng cuộc gọi chỉ đọc cho collector của user-service (dùng secret chung; gateway không proxy /internal).
app.use("/internal", createInternalEvidenceRoutes(internalEvidenceRepository));

// Không route nào khớp
app.use((_req, res) => {
  res.status(404).json({ error: "Endpoint not found" });
});

// Xử lý lỗi chung
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  logger.error({ error: err.message, stack: err.stack });
  res
    .status(err.statusCode || 500)
    .json({ error: err.message || "Internal server error" });
});

export default app;
