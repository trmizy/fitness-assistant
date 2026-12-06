import express, { Request, Response, NextFunction } from "express";
import helmet from "helmet";
import cors from "cors";
import { logger, register, metricsMiddleware, sanitizeUrlForLog } from "@gym-coach/shared";
import { mediaRateLimiter, rateLimiter } from "./middleware/rateLimit.middleware";
import proxyRoutes from "./routes/proxy.routes";
import { disconnectSocketsOfLockedUser } from "./socket/lockDisconnect";
import translateRoutes from "./routes/translate.routes";
import { emailLinkOrigin, isAllowedOrigin } from "./utils/corsOrigins";
import { storageProxies } from "./routes/storage.proxy";
import { validateInternalSecret } from "./utils/internal-secret";

// Cấu hình Express của API gateway: gắn header danh tính, rate limit, rồi chuyển request sang các service phía sau.
const app = express();

// Phải có dòng này để req.ip là IP thật của client. Nếu không, keyGenerator mặc định của
// express-rate-limit lấy IP của peer TCP nối thẳng vào gateway (cloudflared ở dev, nginx "web"
// ở prod), nên mọi user dồn vào một IP proxy và hạn mức chung 100 req/phút bị dùng hết bởi
// tổng lưu lượng, làm nghẽn tất cả cùng lúc. Giá trị `1` = chỉ tin đúng một hop X-Forwarded-For
// (proxy ngay trước gateway), khớp topology một hop của cả hai môi trường. Không dùng `true`
// vì khi đó client tự gửi X-Forwarded-For giả được.
app.set("trust proxy", 1);

// Tệp riêng tư (MinIO, CHỈ môi trường dev) đi qua cùng cửa với API — xem routes/storage.proxy.ts. Đặt
// TRƯỚC helmet/cors: MinIO tự trả header CORS của nó, cors ở đây sẽ nhân đôi Access-Control-Allow-Origin
// và trình duyệt từ chối. Không cần đăng nhập — chữ ký trên URL chính là quyền truy cập.
for (const proxy of storageProxies) app.use(proxy.path, proxy.handler);

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);
app.use(
  cors({
    origin: (origin, callback) => {
      if (isAllowedOrigin(origin)) {
        callback(null, true);
      } else {
        callback(new Error("Not allowed by CORS"));
      }
    },
    credentials: true,
    // Các danh sách admin có phân trang trả tổng số qua các header này; trình duyệt chỉ đọc được nếu expose.
    // Idempotent-Replay: route dispute-case / late-open gắn header này khi trả lại kết quả của request idempotent đã xử lý, UI đọc nó.
    exposedHeaders: ["X-Total-Count", "X-Page", "X-Limit", "Idempotent-Replay"],
  }),
);
// Header danh tính chỉ do gateway đặt. Mọi x-user-* / x-gateway-secret client gửi lên đều bị xoá
// ở mỗi request để không ai tự khai danh tính/role; authMiddleware mới là nơi đặt x-user-* từ JWT
// đã xác thực. Gateway cũng đóng dấu x-gateway-secret để service phía sau biết request đã đi qua
// gateway (thêm một lớp phòng thủ phòng khi lộ port nội bộ; đóng hẳn port nội bộ vẫn là yêu cầu khi triển khai).
// validateInternalSecret phải được gọi ở đây: trước đây hàm có nhưng không ai gọi, nên nếu quên đặt
// biến môi trường thì production vẫn dùng secret mặc định nằm trong source. Gọi lúc khởi động để lỗi to ngay.
validateInternalSecret(process.env.INTERNAL_SERVICE_SECRET, process.env.NODE_ENV);
const GATEWAY_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || "dev_internal_service_secret_change_in_production";
app.use((req: Request, _res: Response, next: NextFunction) => {
  delete req.headers["x-user-id"];
  delete req.headers["x-user-email"];
  delete req.headers["x-user-role"];
  delete req.headers["x-gateway-secret"];
  req.headers["x-gateway-secret"] = GATEWAY_SECRET;
  // IP client cho audit trail ở service phía sau (user-service: chấp nhận điều khoản PT, audit_logs). Tính ở đây theo
  // `trust proxy` của gateway (req.ip = địa chỉ proxy tin cậy nhìn thấy, không có thì là peer socket), không lấy từ client:
  // x-client-ip do client gửi bị xoá trước, và X-Forwarded-For (http-proxy chuyển tiếp nguyên vẹn) không còn là nguồn duy nhất.
  delete req.headers["x-client-ip"];
  if (req.ip) req.headers["x-client-ip"] = req.ip;
  next();
});

// x-public-base-url = host:port mà người gọi thực sự dùng để vào gateway lúc này: IP LAN cùng WiFi,
// `10.0.2.2` từ emulator, hoặc URL quick-tunnel Cloudflare đổi liên tục (`https://xxxx.trycloudflare.com`).
// URL quay về của cổng thanh toán phải mở được trên trình duyệt người trả tiền, và trình duyệt đó
// chỉ quay lại đúng cổng đã đi ra. Hardcode một giá trị trong `.env` (cách cũ) chỉ đúng cho một
// trường hợp. Scheme đọc thẳng từ header thay vì `req.protocol`; cloudflared tắt TLS rồi chuyển
// HTTP thường vào trong nên scheme thật chỉ có ở X-Forwarded-Proto.
// Được các controller checkout của ai-service/gym-service/user-service dùng, cùng kiểu chuyển tiếp như x-gateway-secret ở trên.
app.use((req: Request, _res: Response, next: NextFunction) => {
  const forwardedProto = req.headers["x-forwarded-proto"];
  const proto = (Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto)?.split(",")[0]?.trim() || req.protocol;
  // Chỉ dùng req.get("host") là sai khi có proxy ở giữa (proxy /api của Vite dev, ALB/CloudFront khi
  // triển khai): các proxy này ghi đè Host thành địa chỉ upstream nội bộ, nên sẽ ra địa chỉ nội bộ
  // thay vì địa chỉ trình duyệt người trả tiền đang dùng. Lỗi đã gặp thật: thanh toán ZaloPay qua
  // web dev server bị redirect về "api-gateway:3000" (địa chỉ Docker nội bộ, trình duyệt không mở
  // được), tiền đã trừ nhưng hợp đồng kẹt PENDING_PAYMENT. Vì vậy ưu tiên X-Forwarded-Host như đã
  // làm với x-forwarded-proto. Phía frontend, vite.config.ts đặt X-Forwarded-Host tường minh
  // trong proxy `configure`, vì `xfwd` của node-http-proxy chuyển -for/-port/-proto nhưng không chuyển -host.
  const forwardedHost = req.headers["x-forwarded-host"];
  const host = (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost)?.split(",")[0]?.trim() || req.get("host");
  delete req.headers["x-public-base-url"]; // không tin giá trị client gửi, cùng nguyên tắc với x-user-*
  if (host) req.headers["x-public-base-url"] = `${proto}://${host}`;

  // Link gửi trong email (đặt lại mật khẩu, lời mời đối tác) KHÔNG được dựng từ x-public-base-url ở trên
  // vì host của nó lấy từ X-Forwarded-Host mà ai cũng giả được. Thay vào đó dùng Origin của trình duyệt,
  // chỉ được đặt khi Origin qua chính sách tin cậy CORS (utils/corsOrigins.ts); bản client tự gửi bị xoá trước.
  // Request từ app native không có Origin nên header này vắng mặt.
  delete req.headers["x-trusted-web-origin"];
  // Host GỐC (không phải X-Forwarded-Host) — chỉ dùng cho dự phòng IP LAN của app Android.
  const trustedOrigin = emailLinkOrigin(req.get("origin") || undefined, req.headers.host);
  if (trustedOrigin) req.headers["x-trusted-web-origin"] = trustedOrigin;
  next();
});

// Hai bucket riêng: API thường (mặc định 100 req/phút) và đọc ảnh công khai (mặc định 1000 req/phút), xem rateLimit.middleware.ts.
app.use(rateLimiter);
app.use(mediaRateLimiter);
app.use(metricsMiddleware());

// Ghi log request (path đã lọc phần nhạy cảm bằng sanitizeUrlForLog)
app.use((req: Request, _res: Response, next: NextFunction) => {
  logger.info({
    method: req.method,
    path: sanitizeUrlForLog(req.path),
    ip: req.ip,
    userAgent: req.get("user-agent"),
  });
  next();
});

app.get("/health", (_req, res) => {
  res.json({
    status: "healthy",
    service: "api-gateway",
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

app.get("/metrics", async (_req, res) => {
  res.set("Content-Type", register.contentType);
  res.end(await register.metrics());
});

// Khi tài khoản bị khoá thì ngắt các socket đang mở của user đó
app.use(disconnectSocketsOfLockedUser);
app.use("/", translateRoutes);
app.use("/", proxyRoutes);

// Không route nào khớp
app.use((_req, res) => {
  res.status(404).json({
    success: false,
    error: { code: "NOT_FOUND", message: "Endpoint not found" },
  });
});

// Xử lý lỗi chung; production che message thật để không lộ chi tiết nội bộ
app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
  logger.error({ error: err.message, stack: err.stack, path: sanitizeUrlForLog(req.path) });
  res.status(err.statusCode || 500).json({
    success: false,
    error: {
      code: err.code || "INTERNAL_ERROR",
      message:
        process.env.NODE_ENV === "production"
          ? "Internal server error"
          : err.message,
    },
  });
});

export default app;
