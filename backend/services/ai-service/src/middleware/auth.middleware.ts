/**
 * Middleware xác thực của ai-service.
 *
 * Mô hình tin cậy, có hai loại caller được chấp nhận, kiểm theo thứ tự:
 * 1. Service / gateway tin cậy (chứng minh bằng INTERNAL_SERVICE_SECRET)
 *    Header `x-internal-token` khớp INTERNAL_SERVICE_SECRET. Chỉ khi đó `x-user-id` / `x-user-role`
 *    mới được tin là danh tính caller khai báo. Đường này dùng cho:
 *      - Express gateway (docker/local), và
 *      - các lời gọi service-to-service thật sự không mang JWT người dùng, ví dụ fitness-service gọi
 *        POST /ai/analyze-cycle, /ai/assess-cycle, /ai/analyze-feedback, /ai/generate-client-plan-draft.
 *
 * 2. Người dùng cuối (chứng minh bằng JWT thật)
 *    Header `Authorization: Bearer <JWT>`, được xác minh với auth-service qua AUTH_LAMBDA_NAME
 *    (Lambda Invoke trực tiếp) hoặc AUTH_SERVICE_URL. Danh tính và role lấy từ payload token ĐÃ XÁC
 *    MINH, không bao giờ từ `x-user-id` / `x-user-role` (ai cũng đặt được). Đây là đường API Gateway
 *    dùng khi gọi thẳng Lambda này mà không có Express gateway chèn header.
 *
 * Request không thuộc hai loại trên bị từ chối 401. `x-user-id` đứng một mình chỉ được chấp nhận khi
 * INTERNAL_SERVICE_SECRET chưa đặt VÀ NODE_ENV không phải production (tiện cho dev local).
 *
 // Nếu INTERNAL_SERVICE_SECRET chưa đặt ở production thì requireAuth từ chối (500) thay vì tin `x-user-id`
 // (fail closed). Lưu ý: router /internal/* (routes/internal.routes.ts) KHÔNG đi qua requireAuth; nó tự so header
 // `x-service-secret` bằng requireInternalSecret.
 */
import { Request, Response, NextFunction } from "express";
import { ApiError } from "../errors/api-error";
import { logger, secretMatches } from "@gym-coach/shared";
import { verifyToken } from "../clients/auth-service.client";

// Mở rộng kiểu Request của Express để mọi handler có `req.context` đúng kiểu.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      context: {
        userId: string;
        /**
         * Role của caller. Với đường Bearer là role trong JWT đã xác minh; với đường service tin cậy
         * là header `x-user-role`.
         */
        role: string;
        /** Header Authorization gốc, được chuyển tiếp khi gọi profile/fitness-service thay mặt người dùng */
        authorizationHeader?: string;
        /**
         * Cách caller chứng minh danh tính; chỉ requireAuth gán, không bao giờ đọc từ header của request:
         *  - "service":      chứng minh INTERNAL_SERVICE_SECRET và KHÔNG mang bearer của người dùng (lời gọi
         *                    service-to-service thật, như fitness-service). Đây là loại duy nhất mà route
         *                    chỉ dành cho service chấp nhận.
         *  - "gateway_user": chứng minh INTERNAL_SERVICE_SECRET VÀ có bearer của người dùng, tức Express gateway
         *                    chuyển tiếp người dùng đã đăng nhập (gateway gắn secret vào mọi request nó proxy,
         *                    nên chỉ nhìn secret thì không phân biệt được với fitness-service).
         *  - "user":         JWT người dùng được xác minh trực tiếp với auth-service.
         */
        callerKind?: "service" | "gateway_user" | "user";
      };
    }
  }
}

function extractHeader(req: Request, name: string): string | undefined {
  const value = req.headers[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

function bearerToken(req: Request): string | null {
  const header = extractHeader(req, "authorization");
  if (!header?.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  return token || null;
}

/**
 * Phân biệt token bị từ chối thật sự với việc không hỏi được auth-service.
 *
 * Lỗi từng gặp trên AWS DEV (2026-09-30): người dùng có token còn hạn vẫn nhận "Invalid or expired
 * token". verifyToken() gọi auth-service bằng Lambda invoke trực tiếp (clients/lambda-http.client.ts);
 * khi invoke bị AWS throttle (chạm giới hạn concurrency, ~130 lần throttle trong 5 phút trên
 * fitness-assistant-dev-auth) hoặc timeout thì SDK/axios ném lỗi không có `.response`, vì
 * auth-service chưa kịp trả lời. Trước đây lỗi đó bị báo giống hệt 401 thật, khiến người có token hợp lệ
 * bị báo phiên không hợp lệ, và làm hỏng cơ chế refresh-and-retry của frontend (401 nghĩa là "đăng nhập
 * lại", không phải "lời gọi xác minh bị lỗi tạm thời"). Chỉ câu trả lời thật từ auth-service mới là
 * từ chối thật; còn lại coi là lỗi tạm thời.
 */
export function isDefiniteTokenRejection(error: unknown): boolean {
  const err = error as { response?: { status?: number } } | null | undefined;
  const status = err?.response?.status;
  // Handler /auth/verify của auth-service (verifyToken trong auth.service.ts) chỉ ném 401 (token sai/hết hạn/
  // user không tồn tại) hoặc 403 (tài khoản bị khoá) khi đã kết luận xong về token. Status khác (500 do lỗi
  // nội bộ) hoặc không có status (invoke chưa nhận được phản hồi HTTP: bị throttle, timeout, lỗi mạng) nghĩa
  // là chưa biết token có hợp lệ hay không.
  return status === 401 || status === 403;
}

// Gắn `req.context` cho request. Thứ tự: (1) service/gateway có secret, (2) Bearer JWT xác minh
// với auth-service, (3) chỉ dev khi không đặt secret. Lỗi xác minh tạm thời trả 503 chứ không phải 401.
export async function requireAuth(
  req: Request,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  const secret = process.env.INTERNAL_SERVICE_SECRET;
  const isDev = process.env.NODE_ENV !== "production";
  const authorizationHeader = extractHeader(req, "authorization");

  // 1. Service / gateway tin cậy: có secret thì tin x-user-id / x-user-role
  if (secret && secretMatches(extractHeader(req, "x-internal-token"), [secret])) {
    const rawUserId = extractHeader(req, "x-user-id");
    if (!rawUserId || rawUserId.trim() === "") {
      return next(
        new ApiError(
          "UNAUTHORIZED",
          "Missing user identity in gateway headers",
          401,
        ),
      );
    }
    req.context = {
      userId: rawUserId.trim(),
      role: (extractHeader(req, "x-user-role") ?? "").trim(),
      authorizationHeader,
      callerKind: bearerToken(req) ? "gateway_user" : "service",
    };
    return next();
  }

  // 2. Bearer JWT của người dùng, xác minh độc lập với auth-service
  const token = bearerToken(req);
  if (token) {
    try {
      const user = await verifyToken(token);
      if (!user?.id) {
        return next(new ApiError("UNAUTHORIZED", "Invalid or expired token", 401));
      }
      req.context = {
        userId: user.id,
        role: (user.role ?? "").trim(),
        authorizationHeader,
        callerKind: "user",
      };
      return next();
    } catch (error) {
      logger.warn(
        { err: (error as Error)?.message, path: req.path },
        "[ai-service] token verification failed",
      );
      if (!isDefiniteTokenRejection(error)) {
        return next(
          new ApiError(
            "SERVICE_UNAVAILABLE",
            "Unable to verify session right now — please retry",
            503,
          ),
        );
      }
      return next(new ApiError("UNAUTHORIZED", "Invalid or expired token", 401));
    }
  }

  // 3. Tiện cho dev local (chưa đặt secret, không phải production)
  if (!secret) {
    if (!isDev) {
      // Production mà thiếu secret: cấu hình sai, từ chối cho an toàn.
      // Misconfigured production service — fail safe.
      return next(
        new ApiError(
          "INTERNAL_ERROR",
          "Service authentication is not configured",
          500,
        ),
      );
    }
    const rawUserId = extractHeader(req, "x-user-id");
    if (!rawUserId) {
      return next(
        new ApiError("UNAUTHORIZED", "Missing x-user-id header", 401),
      );
    }
    logger.warn(
      { path: req.path },
      "INTERNAL_SERVICE_SECRET not set — trusting x-user-id without token validation (dev mode only)",
    );
    req.context = {
      userId: rawUserId,
      role: (extractHeader(req, "x-user-role") ?? "").trim(),
      authorizationHeader,
      callerKind: "service",
    };
    return next();
  }

  return next(
    new ApiError(
      "UNAUTHORIZED",
      "Request must carry a valid Bearer token or originate from the API gateway",
      401,
    ),
  );
}
