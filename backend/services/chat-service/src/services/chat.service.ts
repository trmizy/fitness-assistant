import { createHash } from "node:crypto";
import { logger } from "@gym-coach/shared";
import { chatRepository } from "../repositories/chat.repository";
import { canCreateDirectChat } from "./chat.policy";
import { getIo } from "../socket";
import { getInternalUser } from "../clients/auth-service.client";
import { pushNewMessage } from "./push-relay";

// Nghiệp vụ chat: tạo/lấy cuộc trò chuyện 1-1, liệt kê, đọc và gửi tin nhắn (REST), kèm kiểm tra người tham gia.
// Secret gọi nội bộ sang auth-service (chấp nhận cả hai tên biến, giá trị mặc định chỉ để dev)
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET ||
  process.env.INTERNAL_API_SECRET ||
  "dev_internal_service_secret_change_in_production";

// Lấy tên/role của user từ auth-service; lỗi thì trả giá trị dự phòng "Người dùng" để danh sách chat vẫn hiện được
async function fetchUserInfo(
  userId: string,
): Promise<{ id: string; firstName: string; lastName: string; role: string }> {
  try {
    const data = await getInternalUser(userId, INTERNAL_SERVICE_SECRET);
    const user = data.user;
    if (user) {
      return {
        id: user.id,
        firstName: user.firstName || "",
        lastName: user.lastName || "",
        role: user.role || "CUSTOMER",
      };
    }
  } catch (err) {
    logger.warn({ userId }, "Failed to fetch user info for chat");
  }
  return { id: userId, firstName: "Người dùng", lastName: "", role: "CUSTOMER" };
}

/**
 * Tài khoản này có chắc chắn đã bị vô hiệu hoá không? Chỉ `isActive === false` rõ ràng từ auth-service mới tính:
 * khi chính việc tra cứu lỗi thì tin nhắn KHÔNG bị từ chối (sự cố tra cứu không được làm câm mọi cuộc chat;
 * token của người gửi đã được auth-service xác thực cho chính request này).
 */
async function isAccountDeactivated(userId: string): Promise<boolean> {
  try {
    const data = await getInternalUser(userId, INTERNAL_SERVICE_SECRET);
    return data?.user?.isActive === false;
  } catch (err) {
    logger.warn({ userId }, "Could not check account status before sending a chat message");
    return false;
  }
}

/** Dòng hệ thống đăng khi hợp đồng đã thanh toán kết nối PT và client (chữ hiển thị trên giao diện). */
export function contractConnectedContent(packageName?: string | null): string {
  const name = (packageName ?? "").trim();
  return `Hai bạn đã kết nối qua hợp đồng ${name || "huấn luyện"}. Hãy nhắn tin để trao đổi lịch tập.`;
}

/** UUID cố định (dạng v5, sinh từ SHA-1 của contractId) của dòng "đã kết nối qua hợp đồng", để đăng hai lần thì trùng khoá chính. */
export function contractConnectedMessageId(contractId: string): string {
  const h = createHash("sha1").update(`contract-connected:${contractId}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export const NOT_PARTICIPANT_MESSAGE = "Bạn không thuộc cuộc trò chuyện này";
export const PEER_DEACTIVATED_MESSAGE =
  "Không thể gửi tin nhắn: tài khoản của người nhận hiện không hoạt động";

export const chatService = {
  /**
   * Từ chối (403, thông báo tiếng Việt) khi có người tham gia KHÁC của cuộc trò chuyện là tài khoản bị khoá /
   * vô hiệu hoá. Trả về cuộc trò chuyện để nơi gọi khỏi đọc lại lần nữa.
   */
  async assertPeersActive(conversationId: string, senderId: string) {
    const conversation =
      await chatRepository.findConversationById(conversationId);
    const others = (conversation?.participants ?? []).filter(
      (p) => p.userId !== senderId,
    );
    const lockedFlags = await Promise.all(
      others.map((p) => isAccountDeactivated(p.userId)),
    );
    if (lockedFlags.some(Boolean)) {
      throw Object.assign(new Error(PEER_DEACTIVATED_MESSAGE), {
        statusCode: 403,
      });
    }
    return conversation;
  },

  // Lấy hoặc tạo cuộc trò chuyện 1-1: không cho nhắn cho chính mình, và chỉ tạo khi chính sách chat (chat.policy) cho phép
  async createOrGetDirectConversation(
    requestingUserId: string,
    targetUserId: string,
    authToken: string,
  ) {
    if (requestingUserId === targetUserId) {
      throw Object.assign(new Error("Bạn không thể nhắn tin cho chính mình"), {
        statusCode: 400,
      });
    }

    const allowed = await canCreateDirectChat(
      requestingUserId,
      targetUserId,
      authToken,
    );
    if (!allowed) {
      throw Object.assign(
        new Error("Chỉ có thể nhắn tin giữa huấn luyện viên và học viên có liên hệ với nhau"),
        { statusCode: 403 },
      );
    }

    // Lấy-hoặc-tạo dưới khoá theo từng cặp user (idempotent; bấm "Nhắn tin" hai lần cùng lúc vẫn chỉ ra MỘT cuộc trò chuyện).
    const { conversation, created } =
      await chatRepository.findOrCreateDirectConversation(
        requestingUserId,
        targetUserId,
      );
    return { id: conversation.id, conversation, created };
  },

  /**
   * NỘI BỘ (user-service gọi sau khi thanh toán hợp đồng kích hoạt nó): bảo đảm PT và client có cuộc trò chuyện 1-1
   * và đăng MỘT dòng hệ thống báo đã kết nối. Bên gọi là service tin cậy (secret dùng chung) nên không kiểm tra lại
   * điều kiện chat: hợp đồng chính là quan hệ.
   *
   * Idempotent ở cả hai mức: cuộc trò chuyện là lấy-hoặc-tạo, và dòng hệ thống mang id sinh từ id hợp đồng, nên thử lại /
   * webhook gửi lại sẽ trùng khoá chính và không đăng lần hai.
   */
  async connectContractParties(input: {
    ptUserId: string;
    clientUserId: string;
    contractId: string;
    packageName?: string | null;
  }) {
    if (input.ptUserId === input.clientUserId) {
      throw Object.assign(new Error("Hai người dùng phải khác nhau"), { statusCode: 400 });
    }
    const { conversation, created } =
      await chatRepository.findOrCreateDirectConversation(
        input.ptUserId,
        input.clientUserId,
      );
    const content = contractConnectedContent(input.packageName);
    const message = await chatRepository.createMessageOnce(
      contractConnectedMessageId(input.contractId),
      conversation.id,
      "system",
      content,
    );
    if (message) {
      const io = getIo();
      if (io) {
        const payload = {
          id: message.id,
          authorId: message.senderId,
          content: message.content,
          createdAt: message.createdAt,
          conversationId: message.conversationId,
        };
        for (const p of conversation.participants) {
          io.to(`user:${p.userId}`).emit("chat:message", payload);
          io.to(`user:${p.userId}`).emit("chat:conversation_updated", {
            conversationId: conversation.id,
            lastMessage: { content: message.content, createdAt: message.createdAt },
          });
        }
      }
    }
    return { conversationId: conversation.id, conversationCreated: created, messagePosted: !!message };
  },

  // Danh sách cuộc trò chuyện của user, kèm thông tin người còn lại và tin nhắn cuối
  async listConversations(userId: string) {
    const rawConversations =
      await chatRepository.findConversationsByUserId(userId);

    // Bổ sung thông tin của người tham gia còn lại
    const conversations = await Promise.all(
      rawConversations.map(async (conv) => {
        const otherParticipant = conv.participants.find(
          (p) => p.userId !== userId,
        );
        const otherUser = otherParticipant
          ? await fetchUserInfo(otherParticipant.userId)
          : { id: "", firstName: "Người dùng", lastName: "", role: "CUSTOMER" };

        const lastMsg = conv.messages?.[0];
        return {
          id: conv.id,
          type: conv.type,
          otherUser,
          lastMessage: lastMsg
            ? { id: lastMsg.id, content: lastMsg.content, createdAt: lastMsg.createdAt }
            : null,
          lastMessageAt: conv.lastMessageAt,
          createdAt: conv.createdAt,
        };
      }),
    );

    return conversations;
  },

  // Đọc tin nhắn: chỉ người tham gia mới đọc được (403 nếu không)
  async getMessages(
    conversationId: string,
    userId: string,
    page: number,
    limit: number,
    beforeId?: string,
  ) {
    const isParticipant = await chatRepository.isUserParticipant(
      conversationId,
      userId,
    );
    if (!isParticipant) {
      throw Object.assign(new Error(NOT_PARTICIPANT_MESSAGE), {
        statusCode: 403,
      });
    }

    const skip = (page - 1) * limit;
    const messages = await chatRepository.findMessagesByConversationId(
      conversationId,
      {
        skip,
        take: limit,
        beforeId,
      },
    );
    // Đổi senderId thành authorId cho khớp với frontend
    return messages.map((m) => ({
      id: m.id,
      authorId: m.senderId,
      content: m.content,
      createdAt: m.createdAt,
      conversationId: m.conversationId,
    }));
  },

  // Gửi tin nhắn qua REST: kiểm tra người gửi thuộc cuộc trò chuyện và người kia chưa bị khoá, rồi lưu, phát realtime và đẩy push
  async sendMessage(conversationId: string, senderId: string, content: string) {
    const isParticipant = await chatRepository.isUserParticipant(
      conversationId,
      senderId,
    );
    if (!isParticipant) {
      throw Object.assign(new Error(NOT_PARTICIPANT_MESSAGE), {
        statusCode: 403,
      });
    }

    // Người ở đầu kia bị khoá/vô hiệu hoá: không lưu gì và không báo ai.
    const conversation = await chatService.assertPeersActive(
      conversationId,
      senderId,
    );

    const message = await chatRepository.createMessage(
      conversationId,
      senderId,
      content,
    );

    // Đường REST này từng lưu tin mà không báo ai: chỉ đường Socket.IO (chat.handler.ts) mới phát
    // chat:new_message/chat:conversation_updated. Người gửi qua REST (app mobile, hoặc web có socket vừa rớt)
    // khiến người nhận không thấy cập nhật trực tiếp, chỉ thấy sau khi tải lại. Nên phát lại giống handler
    // socket để CẢ HAI đường gửi đều báo người tham gia như nhau.
    const io = getIo();
    if (io) {
      io.to(conversationId).emit("chat:new_message", message);
      if (conversation) {
        for (const p of conversation.participants) {
          io.to(`user:${p.userId}`).emit("chat:conversation_updated", {
            conversationId,
            lastMessage: { content: message.content, createdAt: message.createdAt },
          });
        }
      }
    }
    // Push điện thoại cho những người còn lại, giống đường gửi qua socket.
    if (conversation) {
      void pushNewMessage({
        conversationId,
        senderId,
        content: message.content,
        participantIds: conversation.participants.map((p) => p.userId),
      });
    }

    return {
      id: message.id,
      authorId: message.senderId,
      content: message.content,
      createdAt: message.createdAt,
      conversationId: message.conversationId,
    };
  },
};
