import serverless from "serverless-http";
import { LAMBDA_BINARY_CONTENT_TYPES } from "./config/lambda-binary";
import {
  ensureDatabaseUrlConfigured,
  validateRequiredRuntimeConfig,
} from "./config/lambda-runtime";

// Entry point Lambda, cùng cấu trúc với auth-service/src/lambda.ts. `app` được import muộn, SAU khi secret DB đã được
// đưa vào DATABASE_URL, để `new PrismaClient()` trong repositories/profile.repository.ts (đọc DATABASE_URL ngay lúc khởi tạo)
// không bao giờ chạy trước khi biến env đó tồn tại. Handler được cache và dùng lại giữa các lần warm invoke: cùng một
// PrismaClient, cùng connection pool, không $connect/$disconnect cho từng request.
let cachedHandler: ReturnType<typeof serverless> | null = null;

async function getHandler(): Promise<ReturnType<typeof serverless>> {
  if (cachedHandler) return cachedHandler;

  await ensureDatabaseUrlConfigured();
  validateRequiredRuntimeConfig();

  const { default: app } = await import("./app");
  // Một dòng audit ở cold start (server.ts có dòng này, nhưng Lambda không đi qua server.ts).
  const { auditDisputeRuntimeGate } = await import("./services/dispute-case/flags");
  auditDisputeRuntimeGate();
  cachedHandler = serverless(app, {
    provider: "aws",
    requestId: "x-request-id",
    binary: LAMBDA_BINARY_CONTENT_TYPES,
  });

  return cachedHandler;
}

export async function handler(event: object, context: object) {
  const lambdaHandler = await getHandler();
  // aws-dev: làm mới kết luận của payment-service (không có setInterval trên Lambda); no-op ở mọi chế độ khác.
  const { ensurePeerVerdictFresh } = await import("./services/dispute-case/payment-peer");
  await ensurePeerVerdictFresh();
  return lambdaHandler(event, context);
}
