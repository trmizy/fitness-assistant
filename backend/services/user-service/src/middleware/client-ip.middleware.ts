import net from "node:net";
import type { Request, Response, NextFunction } from "express";
import { isAcceptedServiceSecret } from "./serviceSecret.middleware";

/**
 * Xác định IP của client để ghi audit (auditMeta trong services/audit.service.ts).
 *
 * user-service không bật `trust proxy` nên `req.ip` luôn là peer của socket, tức địa chỉ gateway. Gateway proxy bằng
 * http-proxy-middleware, không bật `xfwd`, nên X-Forwarded-For đi vào được chuyển tiếp NGUYÊN VẸN, không thêm địa chỉ peer của
 * chính nó. Khi gateway đứng sau MỘT front proxy tin cậy (cùng giả định với `app.set("trust proxy", 1)` của gateway),
 * phần tử ngoài cùng bên phải của header là địa chỉ mà proxy đó nhìn thấy, tức client.
 *
 * Hiện gateway tự đóng dấu IP: nó tính IP client bằng `trust proxy` của chính nó (`req.ip`), xoá mọi `x-client-ip` do client gửi
 * rồi gán `x-client-ip` cho mọi request proxy đi (gateway/src/app.ts). Với request mang secret của gateway, `x-client-ip` hợp lệ
 * được ưu tiên hơn mọi cách tính bên dưới; phép tính trên X-Forwarded-For chỉ là phương án dự phòng cho gateway bản cũ chưa
 * đóng dấu, hoặc dấu không phải IP hợp lệ.
 *
 * Cái gì được tin, cái gì không:
 *   - `x-client-ip` và X-Forwarded-For chỉ được đọc khi request mang secret dùng chung của gateway (`x-gateway-secret`, gateway gắn
 *     cho mọi request sau khi xoá bản do client gửi). Ai gọi thẳng vào user-service, hoặc dùng sai secret, không bao giờ chọn
 *     được IP của mình: sẽ nhận peer của socket, y như `req.ip` trước đây.
 *   - Chỉ dùng phần tử đứng thứ GATEWAY_FRONT_PROXY_HOPS tính từ bên phải (mặc định 1; các phần tử bên trái do client kiểm soát
 *     nên không bao giờ đọc). Phải là IP hợp lệ; nếu không, hoặc có ít phần tử hơn số hop, thì dùng peer của socket.
 *     0 nghĩa là "gọi thẳng gateway": bỏ qua header.
 *   - Secret được kiểm Ở ĐÂY, trước auth middleware, vì authMiddleware xoá x-gateway-secret khỏi request sau khi xác minh token.
 * Hạn chế chỉ của phương án DỰ PHÒNG (do gateway quyết định): nếu gateway bị gọi mà không có front proxy, X-Forwarded-For nó
 * chuyển tiếp chính là thứ client tự gửi. Dấu x-client-ip của gateway bịt lỗ hổng đó, nên được ưu tiên.
 * Không đổi gì khi request không đi qua gateway (AWS Lambda/API Gateway, gọi trực tiếp, test).
 */

export interface ClientIpInput {
  viaGateway: boolean;
  /** Dấu IP của gateway (`x-client-ip`); chỉ xét khi viaGateway. */
  stamped?: string | string[] | undefined;
  forwardedFor: string | string[] | undefined;
  hops: number;
  peer: string | null | undefined;
}

function normalise(ip: string): string {
  return ip.toLowerCase().startsWith("::ffff:") && net.isIPv4(ip.slice(7)) ? ip.slice(7) : ip;
}

/** Hàm quyết định thuần (không đụng request), export để test. */
export function clientIpFrom(input: ClientIpInput): string | null {
  const peer = input.peer ?? null;
  if (input.viaGateway && input.stamped !== undefined) {
    const raw = Array.isArray(input.stamped) ? input.stamped[0] : input.stamped;
    const stamped = typeof raw === "string" ? raw.trim() : "";
    if (stamped && net.isIP(stamped)) return normalise(stamped);
  }
  if (!input.viaGateway || !input.forwardedFor || !Number.isInteger(input.hops) || input.hops < 1) return peer;
  const joined = Array.isArray(input.forwardedFor) ? input.forwardedFor.join(",") : input.forwardedFor;
  const entries = joined.split(",").map((s) => s.trim());
  const candidate = entries.length >= input.hops ? entries[entries.length - input.hops] : "";
  return candidate && net.isIP(candidate) ? normalise(candidate) : peer;
}

// Số front proxy tin cậy đứng trước gateway (env GATEWAY_FRONT_PROXY_HOPS, mặc định 1); giá trị không hợp lệ thì quay về 1.
function frontProxyHops(): number {
  const raw = process.env.GATEWAY_FRONT_PROXY_HOPS;
  if (raw === undefined || raw.trim() === "") return 1;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 1;
}

// Gắn req.clientIp; chỉ coi là đi qua gateway khi x-gateway-secret hợp lệ (kiểm trước khi authMiddleware xoá header này).
export function clientIpMiddleware(req: Request, _res: Response, next: NextFunction) {
  const secret = req.headers["x-gateway-secret"];
  const value = Array.isArray(secret) ? secret[0] : secret;
  (req as Request & { clientIp?: string | null }).clientIp = clientIpFrom({
    viaGateway: isAcceptedServiceSecret(value),
    stamped: req.headers["x-client-ip"],
    forwardedFor: req.headers["x-forwarded-for"],
    hops: frontProxyHops(),
    peer: req.ip || req.socket.remoteAddress,
  });
  next();
}
