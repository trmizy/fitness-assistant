import axios from "axios";
import type { Server, Socket } from "socket.io";
import { logger } from "@gym-coach/shared";
import {
  CLIENT_EVENTS,
  SERVER_EVENTS,
  type ChatMessagePayload,
} from "../events";
import { chatRoom } from "../rooms";
import { getSocketUser } from "../socketAuth";

// Chat qua Socket.IO của gateway. Gateway không tự lưu tin: nó chuyển sang chat-service bằng chính token của người dùng
// nên chat-service vẫn là nơi kiểm tra thành viên và lưu tin.
const CHAT_SERVICE_URL =
  process.env.CHAT_SERVICE_URL || "http://localhost:3005";

type ConversationPayload = {
  conversationId?: unknown;
};

type SendMessagePayload = ConversationPayload & {
  content?: unknown;
};

type TypingPayload = ConversationPayload & {
  typing?: unknown;
};

function readConversationId(payload: ConversationPayload): string | null {
  return typeof payload?.conversationId === "string" &&
    payload.conversationId.trim()
    ? payload.conversationId.trim()
    : null;
}

/**
 * `message` giữ mã ngắn mà client cũ so khớp ("Failed to send message" là chuỗi app mobile ánh xạ sang toast
 * tiếng Việt của nó); `detail` là câu tiếng Việt dành cho người dùng, nếu có.
 */
function emitChatError(socket: Socket, message: string, detail?: string) {
  socket.emit(SERVER_EVENTS.chatError, detail ? { message, detail } : { message });
}

type Ack = ((result: { ok: boolean }) => void) | undefined;

function ackOnce(ack: unknown, ok: boolean) {
  if (typeof ack === "function") (ack as NonNullable<Ack>)({ ok });
}

// Kiểm tra quyền vào cuộc trò chuyện bằng cách đọc thử 1 tin qua chat-service với token của user: 2xx nghĩa là được phép
async function verifyConversationAccess(
  socket: Socket,
  conversationId: string,
): Promise<boolean> {
  const token = socket.data.authToken;
  const { status } = await axios.get(
    `${CHAT_SERVICE_URL}/chat/conversations/${encodeURIComponent(conversationId)}/messages?page=1&limit=1`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      timeout: 5000,
      validateStatus: () => true,
    },
  );

  return status >= 200 && status < 300;
}

/** Câu tiếng Việt mà chat-service gắn kèm khi từ chối (tài khoản bị khoá, quá dài, ...), nếu có. */
function detailFrom(err: unknown): string | undefined {
  const detail = (err as { detail?: unknown })?.detail;
  return typeof detail === "string" && detail ? detail : undefined;
}

// Gửi tin sang chat-service (timeout 10 giây); chat-service từ chối thì ném lỗi kèm lý do trong `detail`
async function forwardMessageToChatService(
  socket: Socket,
  conversationId: string,
  content: string,
): Promise<ChatMessagePayload> {
  const token = socket.data.authToken;
  const { data } = await axios.post(
    `${CHAT_SERVICE_URL}/chat/conversations/${encodeURIComponent(conversationId)}/messages`,
    { content },
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      timeout: 10000,
      validateStatus: () => true,
    },
  );

  if (data?.error || !data?.id) {
    const error = new Error(data?.error || "Chat service rejected message");
    (error as Error & { status?: number }).status = 400;
    if (typeof data?.error === "string") (error as Error & { detail?: string }).detail = data.error;
    throw error;
  }

  return {
    id: String(data.id),
    conversationId,
    authorId: typeof data.authorId === "string" ? data.authorId : undefined,
    senderId: typeof data.senderId === "string" ? data.senderId : undefined,
    content: String(data.content || content),
    createdAt: String(data.createdAt || new Date().toISOString()),
  };
}

/**
 * Mọi thứ một room cuộc trò chuyện nhận được khi có tin mới. Dùng chung cho đường gửi qua socket bên dưới
 * và REST relay (chatRestRelay.ts), nên tin gửi qua REST (đường dự phòng của app mobile khi socket rớt) cũng
 * tới người nhận ngay như tin gửi qua socket. Phát cả tên sự kiện mới và tên cũ để mọi bản client đều nhận được.
 */
export function broadcastChatMessage(io: Server, message: ChatMessagePayload) {
  const room = chatRoom(message.conversationId);
  io.to(room).emit(SERVER_EVENTS.chatMessageNew, message);
  io.to(room).emit(SERVER_EVENTS.chatMessageNewLegacy, message);
  io.to(room).emit(SERVER_EVENTS.chatConversationUpdatedLegacy, {
    conversationId: message.conversationId,
    lastMessage: {
      content: message.content,
      createdAt: message.createdAt,
    },
  });
}

export function registerChatHandlers(io: Server, socket: Socket) {
  socket.on(
    CLIENT_EVENTS.chatJoinConversation,
    async (payload: ConversationPayload, ack?: Ack) => {
      const conversationId = readConversationId(payload);
      if (!conversationId) {
        emitChatError(socket, "Invalid conversation id", "Mã cuộc trò chuyện không hợp lệ");
        ackOnce(ack, false);
        return;
      }

      try {
        const allowed = await verifyConversationAccess(socket, conversationId);
        if (!allowed) {
          emitChatError(socket, "Conversation not available", "Không mở được cuộc trò chuyện này");
          ackOnce(ack, false);
          return;
        }

        await socket.join(chatRoom(conversationId));
        socket.data.activeChatRooms = new Set([
          ...Array.from(socket.data.activeChatRooms || []),
          conversationId,
        ]);
        // Sau khi kết nối lại, client chờ ack này rồi mới đọc lại cuộc trò chuyện, để không sót tin nào gửi giữa
        // lúc đọc và lúc vào room.
        ackOnce(ack, true);
      } catch (err) {
        logger.warn(
          {
            userId: getSocketUser(socket).id,
            conversationId,
            message: err instanceof Error ? err.message : String(err),
          },
          "Socket chat join failed",
        );
        emitChatError(socket, "Failed to join conversation", "Không tham gia được cuộc trò chuyện");
        ackOnce(ack, false);
      }
    },
  );

  socket.on(
    CLIENT_EVENTS.chatLeaveConversation,
    async (payload: ConversationPayload) => {
      const conversationId = readConversationId(payload);
      if (!conversationId) return;
      await socket.leave(chatRoom(conversationId));
      if (socket.data.activeChatRooms instanceof Set) {
        socket.data.activeChatRooms.delete(conversationId);
      }
    },
  );

  const handleSendMessage = async (payload: SendMessagePayload) => {
    const conversationId = readConversationId(payload);
    const content =
      typeof payload?.content === "string" ? payload.content.trim() : "";

    if (!conversationId || !content) {
      emitChatError(
        socket,
        "Message content and conversation id are required",
        "Tin nhắn không được để trống",
      );
      return;
    }

    try {
      const message = await forwardMessageToChatService(
        socket,
        conversationId,
        content,
      );
      broadcastChatMessage(io, message);
    } catch (err) {
      logger.warn(
        {
          userId: getSocketUser(socket).id,
          conversationId,
          message: err instanceof Error ? err.message : String(err),
        },
        "Socket chat send failed",
      );
      emitChatError(socket, "Failed to send message", detailFrom(err));
    }
  };

  socket.on(CLIENT_EVENTS.chatMessageSend, handleSendMessage);
  socket.on(CLIENT_EVENTS.chatMessageSendLegacy, handleSendMessage);

  socket.on(CLIENT_EVENTS.chatTyping, (payload: TypingPayload) => {
    const conversationId = readConversationId(payload);
    if (!conversationId) return;
    // Chỉ socket đã được chấp nhận vào room (chat-service đã xác minh là thành viên) mới được chuyển tín hiệu đang gõ;
    // nếu không, người ngoài bị từ chối vẫn gửi được tín hiệu tới người tham gia thật.
    if (!socket.rooms.has(chatRoom(conversationId))) return;

    const user = getSocketUser(socket);
    socket.to(chatRoom(conversationId)).emit(SERVER_EVENTS.chatTyping, {
      conversationId,
      userId: user.id,
      typing: payload.typing === true,
    });
  });
}
