import { isAccessTokenExpiringSoon } from "./token";

/**
 * CALL-01 — chat-service giữ access token được đưa lúc handshake socket. Token đó chết sau ~15 phút, trong khi trang
 * vẫn tự refresh bản của mình qua REST, nên socket sống lâu khiến mọi cuộc gọi lỗi "Phiên đăng nhập đã hết hạn".
 * Giờ server hỏi client xin token còn sống (`auth:request_token`, khi một cuộc gọi cần và khi token đang giữ hết hạn)
 * rồi xác thực lại câu trả lời với auth-service.
 *
 * Câu trả lời chỉ là token còn dùng được một lúc: nếu refresh không ra token (offline, phiên đã mất) thì trả rỗng và
 * server tự quyết — không bao giờ gửi token cũ, vì server sẽ coi đó là bị từ chối.
 */
export type TokenAck = (answer: { token?: string }) => void;

export interface TokenAnswerDeps {
  ensureFresh: () => Promise<unknown>;
  readToken: () => string | null;
}

export async function answerTokenRequest(ack: unknown, deps: TokenAnswerDeps): Promise<void> {
  if (typeof ack !== "function") return;
  try {
    await deps.ensureFresh();
    const token = deps.readToken();
    (ack as TokenAck)(token && !isAccessTokenExpiringSoon(token) ? { token } : {});
  } catch {
    (ack as TokenAck)({});
  }
}
