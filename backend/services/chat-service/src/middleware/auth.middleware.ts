import { Request, Response, NextFunction } from "express";
import { logger, readGatewayVerifiedUser } from "@gym-coach/shared";
import { verifyToken } from "../clients/auth-service.client";

export interface AuthRequest extends Request {
  user?: { id: string; email: string; role: string };
}

export async function authMiddleware(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) {
  // Đường nhanh: bỏ qua lời gọi sang auth-service khi gateway đã xác thực request (có x-gateway-secret đúng,
  // lý do đầy đủ xem gatewayTrust.ts). Request không mang secret hợp lệ thì rơi xuống bước xác thực qua HTTP bên dưới.
  const verified = readGatewayVerifiedUser(req.headers);
  if (verified) {
    req.user = verified;
    return next();
  }

  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) {
      return res.status(401).json({ error: "No token provided" });
    }

    const token = authHeader.substring(7);
    const data = await verifyToken(token);

    // Fail closed: chỉ danh tính đã xác thực mới đi tiếp. Câu trả lời 2xx mà không có user (auth-service lỗi
    // hoặc trả sai dạng) KHÔNG phải là đã xác thực; thiếu kiểm tra này thì req.user để undefined mà request vẫn vào handler.
    if (!data?.user?.id) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    req.user = data.user;
    return next();
  } catch (error) {
    // auth-service TRẢ LỜI bằng lỗi 4xx (token sai/hết hạn, tài khoản bị khoá): đó là phán quyết về token nên chuyển tiếp
    // (403 giữ 403, còn lại thành 401). Mọi trường hợp khác (không liên lạc được, timeout, DNS, 5xx, Lambda lỗi) nghĩa
    // là không xác thực được token: từ chối bằng 503, không bao giờ đi tiếp như đã xác thực.
    const status = (error as any)?.response?.status;
    if (typeof status === "number" && status >= 400 && status < 500) {
      const message = (error as any)?.response?.data?.error;
      return res.status(status === 403 ? 403 : 401).json({
        error: typeof message === "string" && message ? message : "Invalid or expired token",
      });
    }
    logger.error(error, "Auth middleware error: token could not be verified");
    return res.status(503).json({ error: "Auth service unavailable" });
  }
}
