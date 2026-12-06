import type { NextFunction, Request, Response } from "express";
import axios from "axios";
import { logger } from "@gym-coach/shared";
import { disconnectUserSockets, getSocketServer } from "./index";
import { INTERNAL_SERVICE_SECRET_DEFAULT } from "../utils/internal-secret";

// Hai đường để lệnh khoá tài khoản đến auth-service qua gateway: route admin và route /auth chuyển thẳng.
const DISABLE_PATH = /^\/(?:admin|auth)\/users\/([^/?#]+)\/disable\/?(?:[?#].*)?$/;

/**
 * Chat-service có Socket.IO riêng (chat + call, proxy ở /chat-socket.io) mà việc ngắt socket của gateway
 * không với tới, nên lệnh khoá được chuyển tiếp sang đó. Làm hết sức, không bảo đảm: chat-service chấp nhận
 * một trong hai secret dùng chung, nên thử lần lượt từng secret tiến trình này biết cho đến khi được nhận
 * (chỉ thử secret kế tiếp khi bị 401, lỗi khác thì dừng).
 */
export async function disconnectChatServiceSockets(userId: string): Promise<boolean> {
  const base = (process.env.CHAT_SERVICE_URL || "http://localhost:3005").replace(/\/+$/, "");
  const secrets = [
    ...new Set(
      [process.env.INTERNAL_API_SECRET, process.env.INTERNAL_SERVICE_SECRET || INTERNAL_SERVICE_SECRET_DEFAULT].filter(
        (v): v is string => Boolean(v),
      ),
    ),
  ];
  for (const secret of secrets) {
    try {
      await axios.post(`${base}/internal/users/${encodeURIComponent(userId)}/disconnect`, {}, {
        headers: { "x-internal-secret": secret },
        timeout: 3000,
      });
      return true;
    } catch (err) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      if (status !== 401) {
        logger.warn({ message: err instanceof Error ? err.message : String(err) }, "Could not cut chat-service sockets of locked user");
        return false;
      }
    }
  }
  logger.warn("Chat-service refused every internal secret when cutting sockets of a locked user");
  return false;
}

/** Trả về id user mà request khoá tài khoản của admin nhắm tới, hoặc null nếu request này không phải lệnh khoá. */
export function lockedUserIdFromRequest(method: string | undefined, url: string | undefined): string | null {
  if (method !== "PATCH" || !url) return null;
  const match = DISABLE_PATH.exec(url);
  return match ? decodeURIComponent(match[1]) : null;
}

/**
 * Khi lời gọi admin "khoá tài khoản" kết thúc thành công (status 2xx), ngắt các socket gateway đang mở
 * của user bị khoá. Socket chỉ xác thực lúc handshake, nếu không ngắt thì kết nối đang mở vẫn nhận tin
 * nhắn/thông báo cho đến khi tự rớt. Middleware chỉ nghe status của response; route (xác thực, kiểm tra
 * role, gọi auth-service) không bị đụng tới.
 */
export function disconnectSocketsOfLockedUser(req: Request, res: Response, next: NextFunction) {
  const userId = lockedUserIdFromRequest(req.method, req.originalUrl);
  if (userId) {
    res.on("finish", () => {
      if (res.statusCode < 200 || res.statusCode >= 300) return;
      try {
        disconnectUserSockets(getSocketServer(), userId);
        void disconnectChatServiceSockets(userId);
      } catch (err) {
        logger.warn({ message: err instanceof Error ? err.message : String(err) }, "Could not cut sockets of locked user");
      }
    });
  }
  next();
}
