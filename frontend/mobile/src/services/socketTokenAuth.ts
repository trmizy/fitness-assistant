import { isAccessTokenExpiringSoon } from "./token";

/**
 * CALL-01: chat-service giữ access token được đưa lúc handshake socket. Token đó hết hạn sau khoảng 15 phút, trong khi
 * client vẫn refresh bản của mình qua REST, nên socket sống lâu làm mọi cuộc gọi lỗi "Phiên đăng nhập đã hết hạn".
 * Giờ server chủ động xin token mới (`auth:request_token`, khi một cuộc gọi cần và khi token đang giữ hết hạn) và
 * xác minh lại câu trả lời với auth-service.
 *
 * Câu trả lời chỉ là token còn hạn đủ lâu: nếu refresh không tạo được token (offline, phiên đã mất) thì trả rỗng
 * để server tự quyết, tuyệt đối không gửi token cũ vì server sẽ coi đó là bị từ chối.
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
