import axios from "axios";
import { randomUUID } from "crypto";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { logger } from "@gym-coach/shared";

/**
 * Một đầu mối duy nhất cho mọi lời gọi từ user-service sang auth-service. Hai đường truyền:
 *
 *   A. Runtime AWS Lambda (AUTH_LAMBDA_NAME được đặt): gọi thẳng Lambda fitness-assistant-dev-auth qua Lambda API, không bao giờ qua API Gateway công khai. Nhờ vậy /auth/internal/* không với tới được từ internet:
 *      các route đó không được đăng ký ở API Gateway nào, chỉ service có quyền lambda:InvokeFunction trên đúng function đó mới gọi được.
 *   B. Dev local/Docker (AUTH_LAMBDA_NAME không đặt): lời gọi HTTP AUTH_SERVICE_URL sẵn có, giống hệt điều mọi nơi gọi đã làm trước khi có file này (axios thuần, không đổi hành vi).
 *
 * Mỗi hàm trả `{ status, data }` khi nhận 2xx, cùng dạng mà bên gọi vốn destructure từ `axios.post(...)`. Khi lỗi nó ném:
 *   - AuthServiceUnavailableError: không tới được auth-service (HTTP: từ chối kết nối / hết giờ / DNS; Lambda: lỗi SDK, FunctionError, hoặc payload sai / thiếu). Cùng mẫu GymServiceUnavailableError ở clients/gym.client.ts.
 *   - một Error thường kèm `.response = { status, data }` (dạng giống lỗi axios) khi auth-service đã trả lời bằng mã không phải 2xx, nên mọi `catch (e) { const status = e?.response?.status; ... }` hiện có vẫn chạy y như với lỗi axios thật.
 */

// Đọc mới từ process.env ở MỖI lần gọi chứ không chụp một lần lúc load module (cùng mẫu của config/lambda-runtime.ts). Có hai lý do thật chứ không chỉ cho tiện test: môi trường Lambda còn ấm không được kẹt ở giá trị của lần cold start trước nếu chúng đổi,
// và file này chỉ được import một lần mỗi tiến trình (cache module) nên một hằng được chụp sẽ không bao giờ đọc lại.
function authLambdaName(): string | undefined {
  return process.env.AUTH_LAMBDA_NAME;
}
function authServiceUrl(): string {
  return process.env.AUTH_SERVICE_URL || "http://localhost:3001";
}
function internalServiceSecret(): string {
  return process.env.INTERNAL_SERVICE_SECRET || "dev_internal_service_secret_change_in_production";
}

const DEFAULT_TIMEOUT_MS = 5000;

export class AuthServiceUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`auth-service unreachable: ${(cause as Error)?.message ?? cause}`);
    this.name = "AuthServiceUnavailableError";
  }
}

let lambdaClient: LambdaClient | null = null;
function getLambdaClient(): LambdaClient {
  if (!lambdaClient) {
    lambdaClient = new LambdaClient({ region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION });
  }
  return lambdaClient;
}

type Result = { status: number; data: any };

function throwAxiosShapedError(status: number, data: any): never {
  throw Object.assign(new Error(`auth-service responded ${status}`), { response: { status, data } });
}

/**
 * Dựng event proxy API Gateway HTTP API v2.0 tối thiểu mà adapter serverless-http của auth-service (dist/lambda.handler) cần để định tuyến y như một lời gọi HTTP thường; cùng dạng đã kiểm trên Lambda auth thật đã deploy.
 * Không có trường cookies: auth-service không bao giờ đặt hay đọc cookie (chỉ Bearer token).
 */
function buildHttpApiV2Event(params: {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: unknown;
  query?: Record<string, string>;
}) {
  const { method, path, body, query } = params;
  // Một event API Gateway v2 thật mang query ở cả `rawQueryString` và `queryStringParameters`. Thiếu nó (bản cũ đặt cứng "") thì một lời gọi phân trang / lọc như GET /auth/users?page=2&role=PT tới auth-service KHÔNG có tham số nào.
  const queryEntries = Object.entries(query ?? {});
  const rawQueryString = new URLSearchParams(queryEntries).toString();
  // express.json() ở auth-service chỉ parse body có khai content-type JSON. Event API Gateway thật luôn có; event dựng tay này thì không, nên mọi POST/PATCH nội bộ tới handler với body rỗng và trả 400
  // (vd duyệt đơn PT hỏng ở bước "đồng bộ role sang PT" với "auth-service responded 400").
  const headers =
    body !== undefined
      ? { "content-type": "application/json", ...params.headers }
      : params.headers;
  return {
    version: "2.0",
    routeKey: `${method} ${path}`,
    rawPath: path,
    rawQueryString,
    ...(queryEntries.length ? { queryStringParameters: Object.fromEntries(queryEntries) } : {}),
    headers,
    requestContext: {
      http: {
        method,
        path,
        protocol: "HTTP/1.1",
        sourceIp: "127.0.0.1",
        userAgent: "user-service-lambda-invoke/1.0",
      },
      requestId: randomUUID(),
      stage: "$default",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    isBase64Encoded: false,
  };
}

async function invokeAuthLambda(params: {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: unknown;
  query?: Record<string, string>;
  timeoutMs: number;
}): Promise<Result> {
  const event = buildHttpApiV2Event(params);

  let response;
  try {
    response = await getLambdaClient().send(
      new InvokeCommand({
        FunctionName: authLambdaName(),
        InvocationType: "RequestResponse",
        Payload: Buffer.from(JSON.stringify(event)),
      }),
      { abortSignal: AbortSignal.timeout(params.timeoutMs) },
    );
  } catch (err) {
    // Lỗi cấp SDK: quyền, mạng, không thấy function, hết giờ, ... Không bao giờ log body của event (có thể mang header Authorization), chỉ log chính lỗi truyền tải.
    logger.warn({ err: (err as Error)?.message, path: params.path }, "auth Lambda invoke failed");
    throw new AuthServiceUnavailableError(err);
  }

  if (response.FunctionError) {
    // Chính Lambda ném exception không bắt được (lỗi cấu hình lúc cold start, ...) thay vì auth-service trả lời bằng error handler Express của nó. Payload ở đây là {errorType, errorMessage, trace}:
    // không bao giờ lộ cho bên gọi / log vì có thể lộ chi tiết cài đặt; việc phân loại là lỗi truyền tải mới là điều bên gọi cần.
    logger.warn({ path: params.path }, "auth Lambda returned a FunctionError");
    throw new AuthServiceUnavailableError(new Error("auth Lambda FunctionError"));
  }

  if (!response.Payload || response.Payload.length === 0) {
    throw new AuthServiceUnavailableError(new Error("auth Lambda returned no Payload"));
  }

  let envelope: { statusCode?: number; body?: string; headers?: Record<string, string> };
  try {
    envelope = JSON.parse(Buffer.from(response.Payload).toString("utf8"));
  } catch (err) {
    throw new AuthServiceUnavailableError(new Error("auth Lambda payload was not valid JSON"));
  }

  if (typeof envelope.statusCode !== "number") {
    throw new AuthServiceUnavailableError(new Error("auth Lambda payload missing statusCode"));
  }

  let data: any = undefined;
  if (envelope.body !== undefined && envelope.body !== null && envelope.body !== "") {
    try {
      data = JSON.parse(envelope.body);
    } catch {
      // Body không phải JSON: chuyển nguyên thay vì coi một 2xx có body văn bản thuần là lỗi truyền tải.
      data = envelope.body;
    }
  }

  if (envelope.statusCode >= 200 && envelope.statusCode < 300) {
    return { status: envelope.statusCode, data };
  }
  throwAxiosShapedError(envelope.statusCode, data);
}

async function callHttp(params: {
  method: "get" | "post" | "patch";
  path: string;
  headers: Record<string, string>;
  body?: unknown;
  query?: Record<string, string>;
  timeoutMs: number;
}): Promise<Result> {
  try {
    const { method, path, headers, body, timeoutMs, query } = params;
    const url = `${authServiceUrl()}${path}`;
    const { status, data } =
      method === "get"
        ? await axios.get(url, { headers, timeout: timeoutMs, ...(query && Object.keys(query).length ? { params: query } : {}) })
        : await axios[method](url, body ?? {}, { headers, timeout: timeoutMs });
    return { status, data };
  } catch (err: any) {
    if (axios.isAxiosError(err) && err.response) {
      // auth-service trả lời bằng mã không phải 2xx: không phải lỗi truyền tải. Giữ đúng dạng lỗi axios (`.response.status` / `.response.data`) mà bên gọi vẫn kiểm.
      throw err;
    }
    // Hoàn toàn không có phản hồi: ECONNREFUSED, ETIMEDOUT, lỗi DNS, ...
    throw new AuthServiceUnavailableError(err);
  }
}

async function call(params: {
  method: "get" | "post" | "patch";
  path: string;
  headers: Record<string, string>;
  body?: unknown;
  query?: Record<string, string>;
  timeoutMs?: number;
}): Promise<Result> {
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (authLambdaName()) {
    return invokeAuthLambda({
      method: params.method.toUpperCase(),
      path: params.path,
      headers: params.headers,
      body: params.body,
      query: params.query,
      timeoutMs,
    });
  }
  return callHttp({ ...params, timeoutMs });
}

export const authServiceClient = {
  /**
   * Các route của auth-service dành cho admin (GET /auth/users, PATCH /auth/users/:id/role|enable|disable): chuyển tiếp NGUYÊN header Authorization của chính admin đang gọi; auth-service tự kiểm lại vai trò người thực hiện,
   * không tin gì từ service này. Dùng bởi routes/admin-users.routes.ts, bản thay trên AWS cho phần quản lý user tổng hợp ở gateway.
   */
  forward(
    method: "get" | "patch" | "post",
    path: string,
    authorizationHeader: string,
    body?: unknown,
    opts?: { timeoutMs?: number; query?: Record<string, string> },
  ): Promise<Result> {
    return call({
      method,
      path,
      headers: { Authorization: authorizationHeader },
      body: method === "get" ? undefined : (body ?? {}),
      query: opts?.query,
      timeoutMs: opts?.timeoutMs,
    });
  },

  /** POST /auth/verify: chuyển nguyên header Authorization của chính người gọi. */
  verifyToken(authorizationHeader: string, opts?: { timeoutMs?: number }): Promise<Result> {
    return call({
      method: "post",
      path: "/auth/verify",
      headers: { Authorization: authorizationHeader },
      body: {},
      timeoutMs: opts?.timeoutMs,
    });
  },

  /** GET /auth/internal/*: gắn x-service-secret. */
  internalGet(path: string, opts?: { timeoutMs?: number }): Promise<Result> {
    return call({
      method: "get",
      path,
      headers: { "x-service-secret": internalServiceSecret() },
      timeoutMs: opts?.timeoutMs,
    });
  },

  /** POST /auth/internal/*: gắn x-service-secret. */
  internalPost(path: string, body: unknown, opts?: { timeoutMs?: number }): Promise<Result> {
    return call({
      method: "post",
      path,
      headers: { "x-service-secret": internalServiceSecret() },
      body,
      timeoutMs: opts?.timeoutMs,
    });
  },

  /** PATCH /auth/internal/*: gắn x-service-secret. */
  internalPatch(path: string, body: unknown, opts?: { timeoutMs?: number }): Promise<Result> {
    return call({
      method: "patch",
      path,
      headers: { "x-service-secret": internalServiceSecret() },
      body,
      timeoutMs: opts?.timeoutMs,
    });
  },
};
