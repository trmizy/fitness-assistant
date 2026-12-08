import serverless from "serverless-http";
import {
  ensureDatabaseUrlConfigured,
  validateRequiredRuntimeConfig,
} from "./config/lambda-runtime";

// Handler Lambda cho API (API Gateway -> Express). Handler được tạo một lần rồi dùng lại giữa các lần gọi: lần đầu mới lấy DATABASE_URL (Secrets Manager),
// kiểm tra cấu hình bắt buộc và import ./app, để cold start chỉ trả phí một lần.
let cachedHandler: ReturnType<typeof serverless> | null = null;

async function getHandler() {
  if (!cachedHandler) {
    await ensureDatabaseUrlConfigured();
    validateRequiredRuntimeConfig();
    const { default: app } = await import("./app");
    // Dòng audit cổng dispute ở cold start (server.ts có, Lambda không đi qua server.ts); kết luận này cũng là cái user-service so qua /internal/dispute-runtime-verdict.
    const { paymentGateVerdict } = await import("./services/late-open-settlement-flag");
    const gate = paymentGateVerdict();
    // eslint-disable-next-line no-console
    console.log(`[dispute-runtime-gate] payment-service mode=${gate.mode} open=${gate.open} db=${gate.database || "?"}${gate.refusedBecause ? ` refused=${gate.refusedBecause}` : ""}`);
    cachedHandler = serverless(app, {
      provider: "aws",
      requestId: "x-request-id",
    });
  }
  return cachedHandler;
}

export async function handler(event: any, context: any) {
  const activeHandler = await getHandler();
  return activeHandler(event, context);
}
