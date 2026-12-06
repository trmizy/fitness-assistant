import { Server, Socket } from "socket.io";
import { logger, chatMessagesTotal } from "@gym-coach/shared";
import { chatRepository } from "../repositories/chat.repository";
import { sendMessageSchema } from "../models/chat.models";
import { pushNewMessage } from "../services/push-relay";
import { chatService, NOT_PARTICIPANT_MESSAGE } from "../services/chat.service";

// Sự kiện chat qua socket: vào/rời phòng cuộc trò chuyện và gửi tin nhắn.
interface JoinPayload {
  conversationId: string;
}
interface SendPayload {
  conversationId: string;
  content: string;
}

export function registerChatHandlers(
  io: Server,
  socket: Socket,
  user: { id: string; email: string },
) {
  // Vào room của cuộc trò chuyện: phải là người tham gia (kiểm DB), nếu không thì báo lỗi và không cho vào
  socket.on(
    "chat:join_conversation",
    async ({ conversationId }: JoinPayload) => {
      try {
        const ok = await chatRepository.isUserParticipant(
          conversationId,
          user.id,
        );
        if (!ok) {
          socket.emit("chat:error", {
            message: NOT_PARTICIPANT_MESSAGE,
          });
          return;
        }
        await socket.join(conversationId);
        logger.info(
          { userId: user.id, conversationId },
          "Joined conversation room",
        );
      } catch (error) {
        logger.error(error, "chat:join_conversation error");
        socket.emit("chat:error", { message: "Không tham gia được cuộc trò chuyện" });
      }
    },
  );

  // Rời room của cuộc trò chuyện
  socket.on(
    "chat:leave_conversation",
    async ({ conversationId }: JoinPayload) => {
      await socket.leave(conversationId);
      logger.info(
        { userId: user.id, conversationId },
        "Left conversation room",
      );
    },
  );

  // Gửi tin nhắn
  const handleSendMessage = async ({ conversationId, content }: SendPayload) => {
    try {
      // Dùng cùng schema Zod với endpoint REST POST /conversations/:id/messages (tối thiểu 1, tối đa 5000
      // ký tự); trước đây đường socket chỉ kiểm không rỗng nên gửi qua socket là vượt được giới hạn độ dài của REST.
      const parsed = sendMessageSchema.safeParse({ content });
      if (!parsed.success) {
        socket.emit("chat:error", {
          message: parsed.error.errors[0]?.message || "Nội dung tin nhắn không hợp lệ",
        });
        return;
      }

      // Trước đây mỗi tin nhắn đều gọi lại isUserParticipant, tốn đúng một lần truy vấn DB mà
      // chat:join_conversation ở trên đã trả. socket.rooms là bộ ghi chép sẵn của Socket.IO về các room mà
      // CHÍNH socket này đã vào, và vào room đã phải qua cùng kiểm tra DB đó, nên việc có mặt trong room đáng tin
      // như một truy vấn mới, không cần cache riêng phải đồng bộ hay bị lệch với thực tế.
      if (!socket.rooms.has(conversationId)) {
        socket.emit("chat:error", {
          message: NOT_PARTICIPANT_MESSAGE,
        });
        return;
      }

      // Từ chối (không lưu, không báo ai) khi tài khoản của người kia bị khoá.
      try {
        await chatService.assertPeersActive(conversationId, user.id);
      } catch (lockedError: any) {
        if (lockedError?.statusCode === 403) {
          socket.emit("chat:error", { message: lockedError.message });
          return;
        }
        throw lockedError;
      }

      const message = await chatRepository.createMessage(
        conversationId,
        user.id,
        parsed.data.content,
      );

      // Ghi số liệu tin nhắn
      chatMessagesTotal.inc();

      // Gửi tới MỌI socket trong room cuộc trò chuyện (gồm cả người gửi để xác nhận)
      io.to(conversationId).emit("chat:new_message", message);

      // Đồng thời báo mọi người tham gia qua room cá nhân của họ (để danh sách cuộc trò chuyện cập nhật)
      const conversation =
        await chatRepository.findConversationById(conversationId);
      if (conversation) {
        for (const p of conversation.participants) {
          io.to(`user:${p.userId}`).emit("chat:conversation_updated", {
            conversationId,
            lastMessage: {
              content: message.content,
              createdAt: message.createdAt,
            },
          });
        }
        // Đẩy thông báo tới điện thoại của những người còn lại (làm hết sức, không chờ kết quả).
        void pushNewMessage({
          conversationId,
          senderId: user.id,
          content: message.content,
          participantIds: conversation.participants.map((p) => p.userId),
        });
      }
    } catch (error) {
      logger.error(error, "chat:send_message error");
      socket.emit("chat:error", { message: "Không gửi được tin nhắn" });
    }
  };

  // Phải nghe CẢ HAI tên sự kiện: sendMessage() ở useRealtimeChat.ts của frontend emit tên mới
  // "chat:message:send", còn handler này trước đây chỉ nghe tên cũ "chat:send_message". Vì socket.emit()
  // không xác nhận đã giao, UI xoá ô nhập như đã gửi xong trong khi server không nhận được gì. Cách nghe hai
  // tên giống phía NHẬN "new_message" trong useRealtimeChat.ts (chatMessageNew + chatMessageNewLegacy), nên
  // chạy đúng dù bản frontend đã triển khai emit tên nào.
  socket.on("chat:send_message", handleSendMessage);
  socket.on("chat:message:send", handleSendMessage);
}
