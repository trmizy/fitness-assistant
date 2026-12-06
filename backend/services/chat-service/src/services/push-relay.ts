import { logger } from "@gym-coach/shared";
import { getInternalUser } from "../clients/auth-service.client";
import { sendPush } from "../clients/user-service.client";

/**
 * Các push điện thoại mà chat-service nhờ user-service gửi: cuộc gọi đến (và thông báo "nhỡ" thay thế nó)
 * và tin nhắn chat mới. Toàn bộ làm hết sức, không đảm bảo: không thứ gì ở đây được làm chậm hay làm hỏng một cuộc gọi hay tin nhắn.
 */

const INTERNAL_SECRET =
  process.env.INTERNAL_SERVICE_SECRET ||
  process.env.INTERNAL_API_SECRET ||
  "dev_internal_service_secret_change_in_production";

/** Cuộc gọi CHAT đổ chuông chừng này giây (timeout đổ chuông ở call.handler.ts); push không được sống lâu hơn. */
export const CALL_RING_SECONDS = 30;

const conversationLink = (conversationId: string) => `/client/messages/${conversationId}`;
const callKind = (callType: string) => (callType === "VIDEO" ? "video" : "thoại");

type PushPayload = Parameters<typeof sendPush>[0];

export function incomingCallPush(call: {
  id: string;
  calleeId: string;
  callType: string;
  conversationId: string | null;
}, callerName: string): PushPayload {
  return {
    userId: call.calleeId,
    title: callerName,
    body: `Đang gọi ${callKind(call.callType)} cho bạn…`,
    kind: "CALL",
    link: call.conversationId ? conversationLink(call.conversationId) : undefined,
    data: { callSessionId: call.id, ...(call.conversationId ? { conversationId: call.conversationId } : {}) },
    // Cùng tag với thông báo nhỡ nên thông báo nhỡ thay thế cái này trên thanh thông báo.
    tag: `call-${call.id}`,
    ttlSeconds: CALL_RING_SECONDS,
  };
}

export function missedCallPush(call: {
  id: string;
  calleeId: string;
  callType: string;
  conversationId: string | null;
}, callerName: string): PushPayload {
  return {
    userId: call.calleeId,
    title: callerName,
    body: `Cuộc gọi ${callKind(call.callType)} nhỡ`,
    kind: "CALL",
    link: call.conversationId ? conversationLink(call.conversationId) : undefined,
    data: { callSessionId: call.id, ...(call.conversationId ? { conversationId: call.conversationId } : {}) },
    tag: `call-${call.id}`,
  };
}

/** Một dòng, tối đa 120 ký tự: bản xem trước của thông báo, không phải cả tin nhắn. */
export function messagePreview(content: string): string {
  const flat = content.replace(/\s+/g, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat;
}

export function chatMessagePush(
  recipientId: string,
  conversationId: string,
  senderName: string,
  content: string,
): PushPayload {
  return {
    userId: recipientId,
    title: senderName,
    body: messagePreview(content),
    kind: "CHAT",
    link: conversationLink(conversationId),
    data: { conversationId },
    // Cuộc trò chuyện sôi nổi chỉ giữ một mục trên thanh thông báo, hiện tin mới nhất.
    tag: `chat-${conversationId}`,
  };
}

// Tên hiển thị hiếm khi đổi; mỗi người gửi tra auth-service một lần mỗi vài phút (cache 5 phút) là đủ.
const NAME_TTL_MS = 5 * 60_000;
const nameCache = new Map<string, { name: string | null; at: number }>();

/** "Họ Tên" lấy từ auth-service, hoặc null khi không có tên / không liên lạc được. */
export async function displayName(userId: string): Promise<string | null> {
  const hit = nameCache.get(userId);
  if (hit && Date.now() - hit.at < NAME_TTL_MS) return hit.name;
  let name: string | null = null;
  try {
    const data = await getInternalUser(userId, INTERNAL_SECRET);
    const u = data?.user;
    const full = `${u?.firstName ?? ""} ${u?.lastName ?? ""}`.trim();
    name = full || null;
  } catch {
    // bỏ qua lỗi: nơi gọi có giá trị dự phòng riêng
  }
  nameCache.set(userId, { name, at: Date.now() });
  return name;
}

// Bắn push không chờ; lỗi chỉ ghi warning
function fire(payload: PushPayload) {
  sendPush(payload, INTERNAL_SECRET).catch((err) =>
    logger.warn({ err: (err as Error).message, userId: payload.userId, kind: payload.kind }, "[push-relay] push not sent"),
  );
}

export function pushIncomingCall(
  call: Parameters<typeof incomingCallPush>[0],
  callerName: string,
): void {
  fire(incomingCallPush(call, callerName));
}

export function pushMissedCall(call: Parameters<typeof missedCallPush>[0], callerName: string): void {
  fire(missedCallPush(call, callerName));
}

/** Mọi người tham gia trừ người gửi đều nhận một push. */
export async function pushNewMessage(params: {
  conversationId: string;
  senderId: string;
  content: string;
  participantIds: string[];
}): Promise<void> {
  const recipients = params.participantIds.filter((id) => id !== params.senderId);
  if (recipients.length === 0) return;
  const senderName = (await displayName(params.senderId)) ?? "Tin nhắn mới";
  for (const id of recipients) fire(chatMessagePush(id, params.conversationId, senderName, params.content));
}
