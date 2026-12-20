/**
 * Một đường gọi duy nhất cho mọi request service-to-service đi ra của ai-service, với hai transport sau cùng một chữ ký:
 *
 *   1. Có `<SERVICE>_LAMBDA_NAME` -> Lambda Invoke trực tiếp, mang theo một event API Gateway v2 giả lập (xem lambda-http.client.ts). Đây là đường
 *      AWS: không NAT, không route công khai, không qua API Gateway, và người gọi được IAM phân quyền chứ không chỉ dựa vào một secret dùng chung.
 *   2. Không có -> HTTP thường tới `<SERVICE>_SERVICE_URL`, giống từng byte hành vi của mọi chỗ gọi trước khi có file này. Dev local và docker-compose
 *      vẫn dùng đường này.
 *
 * Tương ứng clients/service-lambda.client.ts của payment-service, mở rộng thêm GET + query-string vì ai-service đọc nhiều hơn ghi (profile, InBody,
 * catalog bài tập, lịch sử workout/dinh dưỡng).
 *
 * Trả `{ status, data }` dạng axios có chủ đích: mọi chỗ gọi hiện có đã destructure `res.data...`, nên chuyển một chỗ gọi sang helper này chỉ đổi dòng
 * gửi request, không đổi các dòng đọc response; lỗi dạng axios do `throwForLambdaHttpError` ném giữ cho các khối catch đọc
 * `err.response?.data?.error?.code` chạy nguyên. Lưu ý: `timeoutMs` chỉ áp dụng cho đường HTTP; đường Lambda invoke không dùng nó.
 *
 * Cố ý không có gym: ai-service không gọi gym-service ở đâu cả.
 */
import axios from "axios";
import { invokeHttpLambda, throwForLambdaHttpError } from "./lambda-http.client";

export type ServiceKey = "auth" | "user" | "fitness" | "payment";

// Bảng cấu hình mỗi service đích: tên env của Lambda, tên env của URL, và URL mặc định.
const serviceConfig: Record<
  ServiceKey,
  { lambdaEnv: string; urlEnv: string; defaultUrl: () => string }
> = {
  auth: {
    lambdaEnv: "AUTH_LAMBDA_NAME",
    urlEnv: "AUTH_SERVICE_URL",
    // Các giá trị mặc định bên dưới tái hiện đúng mặc định vốn có của từng chỗ gọi, nên chạy local/docker không đổi gì.
    defaultUrl: () => "http://auth-service:3001",
  },
  user: {
    lambdaEnv: "USER_LAMBDA_NAME",
    urlEnv: "USER_SERVICE_URL",
    defaultUrl: () =>
      process.env.NODE_ENV === "production"
        ? "http://user-service:3004"
        : "http://localhost:3004",
  },
  fitness: {
    lambdaEnv: "FITNESS_LAMBDA_NAME",
    urlEnv: "FITNESS_SERVICE_URL",
    defaultUrl: () =>
      process.env.NODE_ENV === "production"
        ? "http://fitness-service:3002"
        : "http://localhost:3002",
  },
  payment: {
    lambdaEnv: "PAYMENT_LAMBDA_NAME",
    urlEnv: "PAYMENT_SERVICE_URL",
    defaultUrl: () => "http://localhost:3007",
  },
};

export interface ServiceResponse<T = any> {
  status: number;
  data: T;
}

// Đổi `params` thành query string (bỏ giá trị undefined/null).
function toQueryStringParameters(
  params?: Record<string, unknown>,
): Record<string, string> | undefined {
  if (!params) return undefined;
  const entries = Object.entries(params).filter(
    ([, value]) => value !== undefined && value !== null,
  );
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries.map(([key, value]) => [key, String(value)]));
}

// Hàm gọi service-to-service dùng chung. Có env tên Lambda thì invoke trực tiếp (path chỉ lấy pathname, query gộp từ path và params); không thì HTTP tới URL của service (timeout mặc định 10 s).
export async function requestService<T = any>(params: {
  service: ServiceKey;
  method: "GET" | "POST" | "PUT" | "PATCH";
  path: string;
  params?: Record<string, unknown>;
  body?: unknown;
  // Byte thô thay cho JSON (vd. ảnh gửi OCR cục bộ); người gọi tự đặt header content-type.
  rawBody?: Buffer;
  headers?: Record<string, string>;
  timeoutMs?: number;
}): Promise<ServiceResponse<T>> {
  const config = serviceConfig[params.service];
  const functionName = process.env[config.lambdaEnv];
  const target = new URL(params.path, "http://service.local");
  const queryParams = { ...Object.fromEntries(target.searchParams), ...params.params };
  const query = toQueryStringParameters(queryParams);

  if (functionName) {
    const result = await invokeHttpLambda({
      functionName,
      method: params.method,
      path: target.pathname,
      headers: params.headers,
      queryStringParameters: query,
      body: params.method !== "GET" ? (params.body ?? {}) : undefined,
      rawBody: params.rawBody,
    });
    throwForLambdaHttpError(result);
    return { status: result.statusCode, data: result.body as T };
  }

  const baseUrl = process.env[config.urlEnv] || config.defaultUrl();
  const url = `${baseUrl}${target.pathname}`;
  const timeout = params.timeoutMs ?? 10_000;

  const response =
    params.method === "GET"
      ? await axios.get<T>(url, { headers: params.headers, params: queryParams, timeout })
      : params.method === "PUT"
        ? await axios.put<T>(url, params.body, { headers: params.headers, timeout })
        : params.method === "PATCH"
          ? await axios.patch<T>(url, params.body, { headers: params.headers, timeout })
          : await axios.post<T>(url, params.rawBody ?? params.body, { headers: params.headers, timeout });

  return { status: response.status, data: response.data };
}
