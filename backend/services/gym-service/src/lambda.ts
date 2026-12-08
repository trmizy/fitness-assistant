import serverless from "serverless-http";
import { LAMBDA_BINARY_CONTENT_TYPES } from "./config/lambda-binary";
import {
  ensureDatabaseUrlConfigured,
  validateRequiredRuntimeConfig,
} from "./config/lambda-runtime";
import { assertPartnerS3ProductionSafe } from "./services/partner-s3.guard";

let cachedHandler: ReturnType<typeof serverless> | null = null;

async function getHandler() {
  if (!cachedHandler) {
    await ensureDatabaseUrlConfigured();
    validateRequiredRuntimeConfig();
    // Cùng chốt chặn với server.ts, nhưng Lambda KHÔNG đi qua đó (không có startServer), nên phải
    // gọi lại ở đây — nếu không, cấu hình lưu trữ sai chỉ lộ ra khi có người tải tệp, chứ không
    // chặn ngay lúc khởi tạo như tài liệu đã hứa.
    assertPartnerS3ProductionSafe();
    const { default: app } = await import("./app");
    // Dòng audit cổng dispute ở cold start (server.ts có, Lambda không đi qua server.ts).
    const { gateVerdict, flagVerdict } = await import("./services/complaint-case/flags");
    const gate = gateVerdict();
    // eslint-disable-next-line no-console
    console.log(`[dispute-runtime-gate] gym-service mode=${gate.mode} open=${gate.open} db=${gate.database || "?"}${gate.refusedBecause ? ` refused=${gate.refusedBecause}` : ""} GYM_COMPLAINT_CASE_ENABLED=${process.env.GYM_COMPLAINT_CASE_ENABLED === "true" ? (flagVerdict().refusedBecause ?? "ON") : "off"}`);
    cachedHandler = serverless(app, {
      provider: "aws",
      requestId: "x-request-id",
      binary: LAMBDA_BINARY_CONTENT_TYPES,
    });
  }
  return cachedHandler;
}

export async function handler(event: any, context: any) {
  const activeHandler = await getHandler();
  return activeHandler(event, context);
}

