import axios from "axios";
import { invokeHttpLambda, throwForLambdaHttpError } from "./lambda-http.client";

// Client gọi auth-service. Có AUTH_LAMBDA_NAME (chạy trên AWS) thì gọi thẳng Lambda, không thì gọi HTTP tới AUTH_SERVICE_URL.
const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || "http://localhost:3001";

// Nhờ auth-service xác thực access token (timeout 5 giây). Lỗi 4xx từ auth-service được ném lại để nơi gọi coi là phán quyết về token.
export async function verifyToken(token: string): Promise<any> {
  const headers = { Authorization: `Bearer ${token}` };
  const functionName = process.env.AUTH_LAMBDA_NAME;

  if (functionName) {
    const result = await invokeHttpLambda({
      functionName,
      method: "POST",
      path: "/auth/verify",
      headers,
      body: {},
    });
    throwForLambdaHttpError(result);
    return result.body;
  }

  const { data } = await axios.post(
    `${AUTH_SERVICE_URL}/auth/verify`,
    {},
    { headers, timeout: 5000 },
  );
  return data;
}

// Lấy thông tin user qua endpoint nội bộ, xác thực bằng x-service-secret (timeout 3 giây)
export async function getInternalUser(userId: string, internalSecret: string): Promise<any> {
  const headers = { "x-service-secret": internalSecret };
  const functionName = process.env.AUTH_LAMBDA_NAME;

  if (functionName) {
    const result = await invokeHttpLambda({
      functionName,
      method: "GET",
      path: `/auth/internal/users/${encodeURIComponent(userId)}`,
      headers,
    });
    throwForLambdaHttpError(result);
    return result.body;
  }

  const { data } = await axios.get(
    `${AUTH_SERVICE_URL}/auth/internal/users/${encodeURIComponent(userId)}`,
    { headers, timeout: 3000 },
  );
  return data;
}
