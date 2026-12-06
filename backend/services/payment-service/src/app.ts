import { installAsyncRouteErrorForwarding } from './utils/async-route-errors';
// Phải chạy trước khi router nào xử lý request: một route async bị reject sẽ đi tới error middleware bên dưới, không bao giờ làm sập process.
installAsyncRouteErrorForwarding();
import express from 'express';
import { apiErrorHandler } from './middleware/error-handler';
import { metricsMiddleware, register } from '@gym-coach/shared';
import webhookRoutes from './routes/webhook.routes';
import vnpayReturnRoutes from './routes/vnpay-return.routes';
import paymentRoutes from './routes/payment.routes';
import adminRoutes from './routes/admin.routes';
import adminWithdrawalHistoryRoutes from './routes/admin-withdrawal-history.routes';
import adminWalletsRoutes from './routes/admin-wallets.routes';
import adminGatewayReconciliationRoutes from './routes/admin-gateway-reconciliation.routes';
import internalRoutes from './routes/internal.routes';
import walletRoutes from './routes/wallet.routes';

const app = express();

// Trên AWS mọi route của API Gateway là ANY, nên preflight CORS (OPTIONS) tới Lambda này, nơi auth cấp router (ví dụ /admin) trả 401: trình duyệt từ chối preflight không phải 2xx và trang hiện "Network Error".
// Cấu hình CORS của chính API Gateway cung cấp các header Access-Control-*; chỗ này chỉ cần trả 2xx trước khi chạy bất kỳ auth nào.
app.use((req, res, next) => {
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

// Webhook PHẢI được mount trước express.json() để giữ body thô cho việc xác minh chữ ký HMAC (ZaloPay, VNPay đòi đúng các byte gốc).
app.use('/payments/webhook', express.raw({ type: '*/*' }), webhookRoutes);

// Return-URL của VNPay (trình duyệt redirect sau checkout): GET, không body, không auth; chính query string được ký HMAC và được xác minh bên trong.
app.use('/payments', vnpayReturnRoutes);

app.use(express.json());
app.use(metricsMiddleware());

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'payment-service' });
});

app.get('/metrics', async (_req, res) => {
  res.set('Content-Type', register.contentType);
  res.end(await register.metrics());
});

app.use('/me/payments', paymentRoutes);
app.use('/me', walletRoutes);
// Đối soát cổng chỉ đọc: đặt trước router admin chung để không route '/:id/...' nào che được nó.
app.use('/admin/payments/gateway-reconciliation', adminGatewayReconciliationRoutes);
// Lịch sử rút tiền và trình khám phá ví (chỉ đọc): mount trước router admin chung.
app.use('/admin/payments/withdrawal-history', adminWithdrawalHistoryRoutes);
app.use('/admin/payments/wallets', adminWalletsRoutes);
app.use('/admin/payments', adminRoutes);
app.use('/internal', internalRoutes);

// Error middleware cuối cùng: lỗi kết nối Prisma -> 503 SERVICE_BUSY, mọi thứ khác -> 500 INTERNAL_ERROR.
app.use(apiErrorHandler);

export default app;
