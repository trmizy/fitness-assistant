/**
 * Entrypoint Lambda HTTP: API Gateway (HTTP API, payload 2.0, proxy integration) đứng trước
 * CHÍNH Express `app` mà bản container/local dùng (src/server.ts). File này chỉ đổi dạng
 * event/response của API Gateway v2 sang req/res của Express qua `serverless-http`; không đổi route
 * hay logic nghiệp vụ.
 *
 * Cố ý KHÔNG làm:
 *   - gọi app.listen() (Lambda tự quản socket/vòng đời)
 *   - chạy Worker BullMQ ai.worker.ts (consumer Redis sống lâu; bản Lambda tương đương là worker-lambda.ts)
 *   - chạy setInterval quét auto-accept của personalized-service (bản tương đương là jobs-lambda.ts,
 *     do EventBridge lên lịch)
 *   - ghi đĩa ngoài /tmp
 *
 * Handler: dist/lambda.handler (HTTP API, payload format 2.0, proxy integration).
 *
 * Giới hạn đã biết (audit triển khai AWS, mục 8/21): POST /ai/ask/stream dùng SSE chunked
 * (res.write() trong vòng lặp), nhưng proxy integration của API Gateway gom toàn bộ response Lambda
 * rồi mới trả về, không chuyển tiếp từng đoạn. Route vẫn chạy đúng, client nhận trọn payload SSE một
 * lần thay vì hiệu ứng gõ chữ. Stream thật cần Lambda Function URL với InvokeMode=RESPONSE_STREAM,
 * là tích hợp riêng ngoài API Gateway "fitness-assistant-dev-api" hiện có (xem stream-lambda.ts).
 *
 * Vì transport này gom response, việc làm chậm có chủ đích cho hiệu ứng gõ chữ của controller chỉ
 * tốn thêm thời gian trong hạn ~29 s, nên tắt ở đây (config/stream-pacing.ts) và câu trả lời được
 * gửi thành một sự kiện token duy nhất.
 */
import serverlessHttp from "serverless-http";
import {
  ensureDatabaseUrlConfigured,
  validateRequiredRuntimeConfig,
} from "./config/lambda-runtime";
import { markResponseTransportBuffered } from "./config/stream-pacing";
import { ensureVectorStoreChecked } from "./config/lambda-vector-store-check";

markResponseTransportBuffered();

let cachedHandler: ReturnType<typeof serverlessHttp> | null = null;

/**
 * `./app` được import trễ, SAU khi DATABASE_URL đã được lấy từ Secrets Manager: import sớm hơn sẽ
 * kéo Prisma client vào (qua route/controller) khi DATABASE_URL chưa có, và Prisma từ chối ngay lúc
 * khởi tạo. Cùng thứ tự với lambda.ts của payment-service; đây là lý do file này không có
 * `import app` ở top-level.
 */
async function getHandler() {
  if (!cachedHandler) {
    await ensureDatabaseUrlConfigured();
    validateRequiredRuntimeConfig();
    const { default: app } = await import("./app");
    cachedHandler = serverlessHttp(app, {
      provider: "aws",
      requestId: "x-request-id",
    });
  }
  return cachedHandler;
}

// `ensureVectorStoreChecked` chạy mỗi lần invoke nhưng chỉ kiểm tra một lần trên mỗi container (xem config/lambda-vector-store-check.ts).
export const handler = async (event: unknown, context: unknown) => {
  const activeHandler = await getHandler();
  await ensureVectorStoreChecked();
  return activeHandler(event as never, context as never);
};
