import express from "express";
import helmet from "helmet";
import pinoHttp from "pino-http";
import { logger, httpLogSerializers, register, metricsMiddleware } from "@gym-coach/shared";
import authRoutes from "./routes/auth.routes";

// Express app của auth-service: các route /auth, health và metrics.
const app = express();

app.disable("x-powered-by");
app.use(helmet());
// Cố ý không dùng CORS ở đây: service này chỉ được gọi giữa các service (qua proxy của gateway, hoặc trực
// tiếp từ service backend khác như lời gọi verify token của chat-service), không bao giờ từ trình duyệt.
// Trước đây cors() không tham số đặt Access-Control-Allow-Origin: * ; http-proxy-middleware chuyển nguyên
// header upstream, nên nó ghi đè header CORS theo origin cụ thể của gateway (kèm
// Access-Control-Allow-Credentials: true) bằng tổ hợp wildcard + credentials không hợp lệ khi về tới trình duyệt.
// Dashboard-summary của admin mang danh sách id của mọi hồ sơ trainer (mỗi PT một id, ~40 byte); giới hạn mặc định 1 MB
// sẽ vỡ ở khoảng 25k trainer nên route này cho tới 4 MB. Phải đăng ký TRƯỚC parser chung, vì parser chung bỏ qua body đã được
// parse. Request Lambda tối đa ~6 MB.
app.use("/auth/users/dashboard-summary", express.json({ limit: "4mb" }));
app.use(express.json({ limit: "1mb" }));
app.use(pinoHttp({ logger, serializers: httpLogSerializers }));
app.use(metricsMiddleware());

app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "auth-service" });
});

app.get("/metrics", async (_req, res) => {
  res.set("Content-Type", register.contentType);
  res.end(await register.metrics());
});

app.use("/auth", authRoutes);


// Body JSON sai cú pháp (hoặc lỗi body-parser khác) thì trả JSON, không trả trang HTML mặc định của Express
// kèm stack trace và đường dẫn server. Body thô không bao giờ bị ghi log hay trả ngược lại.
app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  const e = err as { type?: string; status?: number; statusCode?: number } | null;
  if (res.headersSent) {
    next(err);
    return;
  }
  if (err instanceof SyntaxError && e?.status === 400 && "body" in (err as object)) {
    res.status(400).json({ error: "Dữ liệu JSON không hợp lệ", code: "INVALID_JSON" });
    return;
  }
  if (e?.type === "entity.too.large") {
    res.status(413).json({ error: "Dữ liệu gửi lên quá lớn", code: "PAYLOAD_TOO_LARGE" });
    return;
  }
  next(err);
});

export default app;
