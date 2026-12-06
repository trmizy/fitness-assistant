/**
 * Xác minh JWT của người gọi với auth-service, để ai-service tự xác lập danh tính thay vì tin các header `x-user-id` / `x-user-role` do Express gateway chèn.
 *
 * Cùng hợp đồng với clients/auth-service.client.ts của payment-service: `POST /auth/verify` kèm header Bearer, response `{ user: {...} }`
 * (`verify` của auth.controller.ts). Dùng AUTH_LAMBDA_NAME nếu có (Lambda Invoke trực tiếp), không thì AUTH_SERVICE_URL.
 */
import { requestService } from "./service-lambda.client";

export interface VerifiedUser {
  id: string;
  role?: string;
  email?: string;
}

// Điểm chèn cho test, cùng mẫu `bedrockRuntimeDeps.send` (services/bedrock.client.ts) và `sqsDeps`/`bullmqStatsDeps` (workers/queue-provider.ts): cho test mô phỏng
// một câu trả lời nhanh, dứt khoát của auth-service (ví dụ 401 thật) thay vì gọi mạng thật. Nếu không, test gửi token sai dạng mà không có auth-service
// tới được sẽ rơi vào timeout kết nối 5 s, là dạng lỗi tạm thời (không có `.response`), không phải dạng từ chối dứt khoát mà `isDefiniteTokenRejection`
// của auth.middleware.ts yêu cầu để trả 401. Production không bị ảnh hưởng: invoke trực tiếp AUTH_LAMBDA_NAME trả lời trong vài mili giây.
export const authServiceClientDeps = {
  verify: (token: string) =>
    requestService<{ user?: VerifiedUser }>({
      service: "auth",
      method: "POST",
      path: "/auth/verify",
      body: {},
      headers: { Authorization: `Bearer ${token}` },
      timeoutMs: 5000,
    }),
};

export async function verifyToken(token: string): Promise<VerifiedUser | null> {
  const { data } = await authServiceClientDeps.verify(token);
  return data?.user?.id ? data.user : null;
}
