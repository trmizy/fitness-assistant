import { Request, Response, NextFunction } from "express";
import { logger } from "@gym-coach/shared";
import { authServiceClient, AuthServiceUnavailableError } from "../clients/auth-service.client";

// Xác thực mọi request có đăng nhập: gọi auth-service để xác minh Bearer token, rồi gắn danh tính đã xác minh vào req.user.
export interface AuthRequest extends Request {
  user?: { id: string; email: string; role: string };
}

// Ghi danh tính đã xác minh vào req.user và vào các header x-user-*; trả false nếu auth-service không trả về user có id.
function installVerifiedIdentity(
  req: AuthRequest,
  user: { id: string; email?: string | null; role?: string | null },
): boolean {
  if (!user?.id) return false;

  const verifiedUser = {
    id: user.id,
    email: user.email ?? "",
    role: user.role ?? "CUSTOMER",
  };

  req.user = verifiedUser;

  // Các controller cũ trong service vẫn đọc header do gateway chèn (x-user-id, ...). Trên AWS Lambda/API Gateway, traffic
  // công khai từ trình duyệt không được phép giả mạo các header tin cậy đó, nên xoá các header secret và ghi đè
  // x-user-* bằng kết quả auth-service đã xác minh.
  delete req.headers["x-gateway-secret"];
  delete req.headers["x-internal-token"];
  delete req.headers["x-service-secret"];
  req.headers["x-user-id"] = verifiedUser.id;
  req.headers["x-user-email"] = verifiedUser.email;
  req.headers["x-user-role"] = verifiedUser.role;

  return true;
}

export async function authMiddleware(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) {
      return res.status(401).json({ error: "No token provided" });
    }

    // Token không được tự giải mã ở đây: auth-service là nơi duy nhất xác minh.
    const { data } = await authServiceClient.verifyToken(authHeader);

    if (!installVerifiedIdentity(req, data?.user)) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }
    return next();
  } catch (error) {
    // Không gọi được auth-service: trả 503 (lỗi hạ tầng), không phải 401 (token sai).
    if (error instanceof AuthServiceUnavailableError) {
      return res.status(503).json({ error: "Auth service unavailable" });
    }
    // auth-service đã trả lời bằng mã lỗi phía client (401/403): giữ nguyên mã đó, để tài khoản bị khoá (403)
    // không bị gộp thành 401.
    const status = (error as any)?.response?.status;
    if (typeof status === "number" && status >= 400 && status < 500) {
      const message = (error as any)?.response?.data?.error || "Invalid or expired token";
      return res.status(status).json({ error: message });
    }
    logger.error(error, "Auth middleware error");
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}
