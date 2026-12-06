import express, { Request, Response, NextFunction } from "express";
import { metricsMiddleware, register, logger } from "@gym-coach/shared";
import aiRoutes from "./routes/ai.routes";
import planRoutes from "./routes/plan.routes";
import adminAiRoutes from "./routes/admin.routes";
import internalRoutes from "./routes/internal.routes";
import marketplaceRoutes from "./routes/marketplace.routes";
import personalizedServiceRoutes from "./routes/personalized-service.routes";
import adminMarketplaceRoutes from "./routes/admin-marketplace.routes";
import { ApiError, RateLimitedError, formatErrorResponse } from "./errors/api-error";
import { llmService } from "./services/llm.service";

const app = express();

// Preflight CORS (đã tái hiện trên AWS DEV, 2026-09-30): CorsConfiguration của API Gateway HTTP API
// chỉ gắn header access-control-* vào response Lambda trả về, không tự trả lời OPTIONS, vì các route
// `ANY /plans/{proxy+}` và `ANY /ai/{proxy+}` đã chuyển tiếp OPTIONS vào Lambda này.
// Mọi router đều `router.use(requireAuth)` trước, mà preflight của trình duyệt không bao giờ có
// header Authorization, nên bị requireAuth trả 401. Preflight không phải 2xx thì trình duyệt huỷ
// request thật (dù header CORS vẫn đúng); curl/Postman bỏ qua OPTIONS nên không thấy lỗi này.
// Trả 204 cho OPTIONS ngay tại đây, trước mọi router và trước requireAuth; không đụng logic auth.
// API Gateway vẫn gắn header CORS thật lên response 204 này.
app.use((req, res, next) => {
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

// Hai endpoint ảnh nhận ảnh dạng base64 trong JSON (tối đa 4 MB thô, ~5.4 MB sau mã hoá).
// image-chat từng thiếu dòng này nên rơi về giới hạn mặc định 100 KB của express.json(), ảnh thật
// bị từ chối trước khi vào handler (MOBILE_BACKEND_GAPS.md GAP-18).
app.use("/ai/agent/goal-image", express.json({ limit: "6mb" }));
app.use("/ai/agent/image-chat", express.json({ limit: "6mb" }));
app.use(express.json());
app.use(metricsMiddleware());

// Health check, có cả trạng thái Qdrant. `qdrantAvailable` do server.ts gán lúc khởi động
// (và lambda-vector-store-check); export để test có thể mock.
export let qdrantAvailable = false;
export function setQdrantAvailable(available: boolean): void {
  qdrantAvailable = available;
  logger.info({ available }, "Qdrant availability state updated");
}

app.get("/health", async (_req, res) => {
  const llm = await llmService.getHealthStatus();
  res.json({
    status: "ok",
    service: "ai-service",
    retrieval: qdrantAvailable ? "available" : "degraded",
    llmAvailable: llm.llmAvailable,
    llmProvider: llm.llmProvider,
    llmUrl: llm.llmUrl,
    llm,
  });
});

app.get("/metrics", async (_req, res) => {
  res.set("Content-Type", register.contentType);
  res.end(await register.metrics());
});

app.use("/ai", aiRoutes);
app.use("/plans", planRoutes);
// Phải mount TRƯỚC mount chung /admin/ai để /admin/ai/marketplace/* khớp route này trước.
app.use("/admin/ai/marketplace", adminMarketplaceRoutes);
app.use("/admin/ai", adminAiRoutes);
app.use("/marketplace", marketplaceRoutes);
// Dịch vụ cá nhân hoá của PT (Personalized Service) là sản phẩm khác với PublishedPlan/TrainingPackage
// (gói cố định) của marketplaceRoutes. Dùng chung base path "/marketplace" vì cùng thuộc marketplace;
// tên route (/services, /orders) không trùng với (/plans, /packages) của marketplaceRoutes.
app.use("/marketplace", personalizedServiceRoutes);
app.use("/internal", internalRoutes);

// Error handler toàn cục. Phải đủ 4 tham số thì Express mới nhận ra đây là error middleware.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ApiError) {
    // Lỗi rate limit do domain command ném ra (không qua middleware của route) vẫn phải trả Retry-After cho client.
    // A rate-limit refusal raised by a domain command (not the route middleware) still owes the client Retry-After.
    if (err instanceof RateLimitedError) res.setHeader("Retry-After", String(err.retryAfterSeconds));
    res.status(err.statusCode).json(err.toJSON());
    return;
  }
  // Lỗi của body-parser khi body vượt giới hạn: lỗi phía client, không phải lỗi server.
  if ((err as { type?: string })?.type === "entity.too.large") {
    res.status(413).json(formatErrorResponse("VALIDATION_ERROR", "Ảnh quá lớn. Hãy chọn ảnh JPEG/PNG dưới 4 MB."));
    return;
  }
  logger.error({ err }, "Unhandled error");
  res
    .status(500)
    .json(
      formatErrorResponse("INTERNAL_ERROR", "An unexpected error occurred"),
    );
});

export default app;
