import express from "express";
import path from "path";
import fs from "fs";
import helmet from "helmet";
import pinoHttp from "pino-http";
import { logger, register, metricsMiddleware } from "@gym-coach/shared";
import { isLambdaRuntime } from "./utils/runtime.util";
import { clientIpMiddleware } from "./middleware/client-ip.middleware";
import { requestContextMiddleware } from "./middleware/request-context.middleware";
import { requestLogSerializers } from "./utils/request-log-serializers";
import profileRoutes from "./routes/profile.routes";
import inbodyRoutes from "./routes/inbody.routes";
import ptApplicationRoutes from "./routes/pt_application.routes";
import contractRoutes from "./routes/contract.routes";
import notificationRoutes from "./routes/notification.routes";
import sessionRoutes from "./routes/session.routes";
import availabilityRoutes from "./routes/availability.routes";
import internalRoutes from "./routes/internal.routes";
import locationRoutes from "./routes/location.routes";
import trainingLocationRoutes from "./routes/training_location.routes";
import adminRoutes from "./routes/admin.routes";
import disputeCaseRoutes from "./routes/dispute-case.routes";
import adminUsersRoutes from "./routes/admin-users.routes";
import adminOverviewRoutes from "./routes/admin-overview.routes";
import ptServicePackageRoutes from "./routes/pt_service_package.routes";
import mediaRoutes from "./routes/media.routes";

import agenticFitnessRoutes from "./routes/agentic-fitness.routes";

const app = express();

// Trên AWS mọi route API Gateway đều là ANY nên preflight CORS (OPTIONS) cũng chạy vào Lambda này, nơi auth cấp router
// (vd /admin) trả 401. Trình duyệt từ chối preflight không phải 2xx và trang báo "Network Error". Header Access-Control-*
// do cấu hình CORS của API Gateway thêm; ở đây chỉ cần trả 2xx trước khi auth chạy.
app.use((req, res, next) => {
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);
// Cố ý không dùng middleware CORS (xem ghi chú tương ứng ở auth-service/src/app.ts): service này chỉ được gọi qua proxy của
// gateway, và cors() không tham số từng ghi đè header CORS theo origin của gateway thành tổ hợp sai
// (wildcard + credentials) khi http-proxy-middleware chuyển tiếp.
// IP client cho audit: chỉ đọc X-Forwarded-For với request mang secret của gateway (xem middleware).
// Phải chạy trước mọi auth middleware vì chúng xoá x-gateway-secret.
app.use(clientIpMiddleware);
// Lưu base URL công khai của caller (chỉ tin khi đến từ gateway) để ký link presigned theo từng request.
app.use(requestContextMiddleware);
app.use(express.json());
// Serializer mặc định log toàn bộ header (user-agent, x-forwarded-for, x-client-ip) và remoteAddress của socket: đó là dữ liệu
// cá nhân, không được nằm trong log quá 12 tháng lưu giữ. Chỉ log những gì đủ để lần theo một request.
app.use(
  pinoHttp({
    logger,
    serializers: requestLogSerializers,
  }),
);
app.use(metricsMiddleware());

// Tạo sẵn thư mục upload, chỉ khi chạy local/Docker. Trên Lambda bỏ hẳn thay vì thử rồi bắt lỗi: `process.cwd()` ở đó nằm
// dưới thư mục deploy chỉ đọc nên lần nào cũng thất bại (trước đây bọc try/catch để khỏi sập lúc import, nhưng mỗi lần cold
// start vẫn ghi warning cho một việc không bao giờ thành công). Các route ghi vào những thư mục này vốn không được mount
// trên Lambda: xem profile.routes.ts, pt_application.routes.ts và phần multer của inbody.routes.ts (chặn bằng runtime.util.ts).
if (!isLambdaRuntime()) {
  for (const dir of [
    "uploads/pt-applications",
    "uploads/profile-photos",
    "uploads/contracts",
  ]) {
    try {
      const p = path.join(process.cwd(), dir);
      if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
    } catch (err) {
      logger.warn(
        { dir, err: (err as Error).message },
        "Could not create upload directory",
      );
    }
  }
}

// Chỉ có profile-photos (avatar công khai, mức lộ như URL avatar của app mạng xã hội) được phục vụ tĩnh, không cần đăng nhập.
// `pt-applications` (CCCD, ảnh chân dung, chứng chỉ) và `contracts` là giấy tờ định danh/pháp lý, tuyệt đối không được truy
// cập khi chưa qua kiểm tra chủ sở hữu/vai trò: chúng chỉ được trả qua endpoint có xác thực
// /pt-applications/documents/:filename (xem pt_application.routes.ts). Đừng thêm lại mount tĩnh `/uploads` cho cả thư mục:
// trước đây nó phục vụ mọi file trong `uploads/pt-applications` cho bất kỳ ai trên internet mà không cần auth.
app.use(
  "/uploads/profile-photos",
  express.static(path.join(process.cwd(), "uploads/profile-photos")),
);

app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "user-service" });
});

app.get("/metrics", async (_req, res) => {
  res.set("Content-Type", register.contentType);
  res.end(await register.metrics());
});

app.use("/profile/agent", agenticFitnessRoutes);
app.use("/profile", profileRoutes);
app.use("/inbody", inbodyRoutes);
app.use("/pt-applications", ptApplicationRoutes);
app.use("/contracts", contractRoutes);
app.use("/notifications", notificationRoutes);
app.use("/sessions", sessionRoutes);
app.use("/availability", availabilityRoutes);

// Các thao tác chỉ dành cho admin do service này quản lý (buổi tập bị tranh chấp, ...).
// Quản lý user cho admin (GET /admin/users, PATCH /admin/users/:id/{role,enable,disable}) - phải khai báo trước adminRoutes.
app.use("/admin", adminUsersRoutes);
// GET /admin/dashboard, GET /admin/system-monitor: thay cho phần tổng hợp mà gateway làm ở môi trường AWS.
app.use("/admin", adminOverviewRoutes);
app.use("/admin", adminRoutes);

// Dispute Case, phía các bên: client/PT của vụ xem bản đã che thông tin của mình, gửi lời khai và metadata bằng chứng.
app.use("/dispute-cases", disputeCaseRoutes);

// Media công khai: ảnh thể hình của PT (302 sang link presigned GET ngắn hạn, chỉ với ảnh PUBLISHED của PT đang hiển thị).
app.use("/media", mediaRoutes);

// Dữ liệu địa điểm công khai (tỉnh/phường), không cần đăng nhập.
app.use("/locations", locationRoutes);

// Quản lý địa điểm tập của PT, cần đăng nhập (auth nằm trong middleware của router).
app.use("/pt/training-locations", trainingLocationRoutes);

// Chỉ dùng giữa các service, được bảo vệ bằng serviceSecretMiddleware ngay trong router.
// Không được gateway publish ra ngoài.
app.use("/internal", internalRoutes);

// Quản lý gói dịch vụ của PT: /me/service-packages (phía PT) và /pts/:ptUserId/service-packages (phía client).
app.use("/me/service-packages", ptServicePackageRoutes);

// Body JSON hỏng thì trả 400 gọn, không để chuỗi body thô (vd toạ độ GPS) lọt vào log.
app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err instanceof SyntaxError && (err as any)?.status === 400 && "body" in (err as any)) {
    logger.warn({ code: "INVALID_JSON" }, "Malformed JSON request body rejected");
    res.status(400).json({ error: "Dữ liệu JSON không hợp lệ", code: "INVALID_JSON" });
    return;
  }
  next(err);
});

export default app;
