import axios from "axios";
import { invokeHttpLambda, throwForLambdaHttpError } from "./lambda-http.client";

// Đọc mỗi lần gọi (không phải lúc load module): các module import client này gián tiếp (withdrawal.service -> withdrawal-notification.service) có thể load trước khi caller/test đặt env.
const authServiceUrl = () => process.env.AUTH_SERVICE_URL || "http://localhost:3001";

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
    `${authServiceUrl()}/auth/verify`,
    {},
    { headers, timeout: 5000 },
  );
  return data;
}

/**
 * Tài khoản đứng sau một user id, đọc từ route NỘI BỘ của auth-service (service secret). 404 = không có tài khoản đó (ném với response.status 404); mọi lỗi khác được ném nguyên; caller coi "không biết" là từ chối.
 */
export async function getUserInternal(userId: string): Promise<{ id: string; role?: string; isActive?: boolean } | null> {
  const headers = { "x-service-secret": process.env.INTERNAL_SERVICE_SECRET || "dev_internal_service_secret_change_in_production" };
  const path = `/auth/internal/users/${encodeURIComponent(userId)}`;
  const functionName = process.env.AUTH_LAMBDA_NAME;
  if (functionName) {
    const result = await invokeHttpLambda({ functionName, method: "GET", path, headers, body: undefined as any });
    if (result.statusCode === 404) return null;
    throwForLambdaHttpError(result);
    return result.body?.user ?? null;
  }
  try {
    const { data } = await axios.get(`${authServiceUrl()}${path}`, { headers, timeout: 3000 });
    return data?.user ?? null;
  } catch (e: any) {
    if (e?.response?.status === 404) return null;
    throw e;
  }
}

/**
 * Các tài khoản admin ĐANG HOẠT ĐỘNG (id), từ route NỘI BỘ của auth-service (service secret), service duy nhất biết vai trò. Ném lỗi với mọi sự cố; caller (thông báo rút tiền) là best-effort và ghi log.
 */
export async function listActiveAdminIdsInternal(): Promise<string[]> {
  const headers = { "x-service-secret": process.env.INTERNAL_SERVICE_SECRET || "dev_internal_service_secret_change_in_production" };
  const path = "/auth/internal/admins";
  const functionName = process.env.AUTH_LAMBDA_NAME;
  let body: any;
  if (functionName) {
    const result = await invokeHttpLambda({ functionName, method: "GET", path, headers, body: undefined as any });
    throwForLambdaHttpError(result);
    body = result.body;
  } else {
    body = (await axios.get(`${authServiceUrl()}${path}`, { headers, timeout: 3000 })).data;
  }
  return Array.isArray(body?.admins) ? body.admins.map((a: { id?: unknown }) => a?.id).filter((x: unknown): x is string => typeof x === "string" && x.length > 0) : [];
}
