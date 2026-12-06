/**
 * Express 4 chỉ bắt các lần ném ĐỒNG BỘ trong route handler. Promise bị reject từ một handler `async` không có try/catch riêng (GET /admin/payments/finance-overview, /reconciliation, /commissions, ...) không bao giờ tới
 * Express: nó thành unhandled rejection, và trên Node hiện đại điều đó kết thúc cả process: một lỗi Prisma thoảng qua (P2037 "too many connections") từng làm sập mọi thanh toán, ví và webhook đến khi khởi động lại tay.
 *
 * Hàm này chuyển rejection của BẤT KỲ route/middleware handler nào sang `next(err)`, để nó rơi vào error middleware (middleware/error-handler.ts). Cùng cơ chế mà package `express-async-errors` dùng, giữ trong repo (không thêm dependency):
 * Layer.handle_request là nơi duy nhất Express 4 gọi mọi handler, nên không route nào quên được, không như bọc từng trong ~100 handler. Handler đã tự bắt lỗi thì không bị ảnh hưởng (chúng không bao giờ reject). Idempotent;
 * app.ts cài nó trước khi tạo bất kỳ router nào.
 */
const Layer = require('express/lib/router/layer');

const INSTALLED = Symbol.for('gymini.payment.asyncRouteErrors');

export function installAsyncRouteErrorForwarding(): void {
  if (Layer.prototype[INSTALLED]) return;
  Layer.prototype[INSTALLED] = true;
  Layer.prototype.handle_request = function handleRequest(
    this: { handle: (...a: unknown[]) => unknown },
    req: unknown,
    res: unknown,
    next: (err?: unknown) => void,
  ) {
    const fn = this.handle;
    if (fn.length > 3) {
      // đây là error-handling middleware, không phải request handler
      return next();
    }
    try {
      const out = fn(req, res, next) as { catch?: (cb: (e: unknown) => void) => unknown } | undefined;
      if (out && typeof out.catch === 'function') out.catch(next);
    } catch (err) {
      next(err);
    }
  };
}
