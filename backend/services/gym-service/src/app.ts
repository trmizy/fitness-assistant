import { requestContextMiddleware } from './middleware/request-context.middleware';
import path from 'path';
import fs from 'fs';
import express, { NextFunction, Request, Response } from 'express';
import { logger, metricsMiddleware, register, sanitizeUrlForLog } from '@gym-coach/shared';
import { isLambdaRuntime } from './utils/runtime.util';
import publicRoutes from './routes/public.routes';
import ownerRoutes from './routes/owner.routes';
import ownerComplaintCaseRoutes from './routes/owner-complaint-case.routes';
import clientRoutes from './routes/client.routes';
import ptRoutes from './routes/pt.routes';
import adminRoutes from './routes/admin.routes';
import internalRoutes from './routes/internal.routes';
import mediaRoutes from './routes/media.routes';
import { gymMediaController } from './controllers/gym-media.controller';
import { extractUser } from './middleware/auth.middleware';
import { asyncHandler } from './middleware/asyncHandler';
import { legacyCompatRefusalGuard } from './services/legacy-compat.service';
import { localizeErrors } from './middleware/localize-errors.middleware';
import { installViZodErrorMap } from './config/zod-vi';

// N09C-02: message mặc định tiếng Anh của zod ("Required", ...) thành tiếng Việt cho mọi schema không tự đặt message.
installViZodErrorMap();

const app = express();

// Trên AWS mọi route của API Gateway là ANY, nên preflight CORS (OPTIONS) tới tận Lambda này, nơi auth cấp router (vd
// /admin) trả 401 — trình duyệt từ chối preflight không phải 2xx và trang hiện "Network Error". Cấu hình CORS của chính
// API Gateway cung cấp các header Access-Control-*; ở đây chỉ cần trả 2xx trước khi auth chạy.
app.use((req, res, next) => {
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

// Listing Management B3: request của client cũ bị từ chối trên route compat để lại một sự kiện REJECTED_OTHER TRƯỚC khi
// response ra đi. Mount trước body parser để body JSON sai (400) cũng được thấy.
app.use(legacyCompatRefusalGuard);
app.use(express.json());
// Bắt sớm JSON sai bằng 400 INVALID_JSON để message / đoạn trích của body-parser không bao giờ tới logger.error.
app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
  if (err instanceof SyntaxError && (err as any).status === 400 && 'body' in err) {
    res.status(400).json({
      success: false,
      error: { code: 'INVALID_JSON', message: 'Dữ liệu JSON không hợp lệ' },
    });
    return;
  }
  next(err);
});
// N09C-02 / N-A-01: thông điệp lỗi tiếng Việt (giữ nguyên code) và không có văn bản Prisma / đường dẫn tệp trong mọi
// lỗi 5xx — xem utils/error-messages.vi.ts.
app.use(localizeErrors);
// Địa chỉ công khai người gọi đang dùng — cho link tệp ký theo đúng cửa họ đi vào (partner-s3.service.ts).
app.use(requestContextMiddleware);
app.use(metricsMiddleware());

// GYM_BRANCH_FORM_SPEC.md, Phase 3 — Bước 5 "Ảnh". complaint-photos và branch-documents là tư liệu pháp lý / bằng chứng
// và nằm sau các route `serve` có xác thực riêng. Ảnh chi nhánh là công khai — nhưng chỉ ảnh PUBLISHED của chi nhánh
// hiển thị công khai (Listing Management B1). Cố ý KHÔNG còn express.static ở đây: mount tĩnh phục vụ mọi tệp trong thư
// mục, nên ảnh đã rút (RETIRED) hoặc chưa duyệt (STAGED) từng vẫn truy cập được bằng URL.
if (!isLambdaRuntime()) {
  const dir = path.join(process.cwd(), 'uploads/gym-photos');
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    logger.warn({ dir, err: (err as Error).message }, 'Could not create upload directory');
  }
}
// URL cũ (`/uploads/gym-photos/<fileName>`, do app dựng từ tên tệp trần) vẫn chạy — được kiểm ở mỗi request.
app.get('/uploads/gym-photos/:file', asyncHandler(extractUser), asyncHandler(gymMediaController.serveLegacyFile));
// URL ảnh công khai ổn định: /media/gym-photos/:photoId (redirect tới link presigned ngắn hạn, hoặc stream ảnh trên
// đĩa).
app.use('/media', mediaRoutes);

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'gym-service' });
});

app.get('/metrics', async (_req, res) => {
  res.set('Content-Type', register.contentType);
  res.end(await register.metrics());
});

app.use('/', publicRoutes);
app.use('/owner/complaint-cases', ownerComplaintCaseRoutes);
app.use('/owner', ownerRoutes);
app.use('/', clientRoutes);
app.use('/', ptRoutes);
app.use('/admin', adminRoutes);
app.use('/internal', internalRoutes);

// Lưới an toàn cuối cùng: bắt mọi thứ chuyển qua next(err) (mọi route handler nay được bọc trong asyncHandler, nên
// promise bị reject rơi vào đây thay vì làm sập process như unhandled rejection) và mọi lỗi đồng bộ mà Express 4 vốn tự
// bắt. Không bao giờ để lộ stack trace / message lỗi nội bộ cho client.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
  logger.error({ err: err?.message, path: sanitizeUrlForLog(req.path) }, 'Unhandled error in gym-service');
  if (res.headersSent) return;
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599 ? err.status : 500;
  res.status(status).json({ success: false, error: { code: status === 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR', message: status === 500 ? 'Hệ thống đang gặp lỗi. Vui lòng thử lại sau.' : 'Yêu cầu không hợp lệ.' } });
});

export default app;
