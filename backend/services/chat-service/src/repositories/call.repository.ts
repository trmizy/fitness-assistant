import { CallStatus, CallType, CallOrigin } from "@prisma/client";
import { prisma } from "./chat.repository";

export const callRepository = {
  create: (data: {
    conversationId?: string;
    callerId: string;
    calleeId: string;
    callType: CallType;
    status?: CallStatus;
    origin?: CallOrigin;
    coachingSessionId?: string;
  }) =>
    prisma.callSession.create({
      data: {
        ...data,
        // Prisma v5 đòi null tường minh (không phải undefined) cho scalar quan hệ tuỳ chọn;
        // undefined gây lỗi validation "Argument `conversation` is missing".
        conversationId: data.conversationId ?? null,
      },
    }),

  findById: (id: string) => prisma.callSession.findUnique({ where: { id } }),

  updateStatus: (id: string, status: CallStatus, extra?: Record<string, any>) =>
    prisma.callSession.update({
      where: { id },
      data: { status, ...extra },
    }),

  /**
   * Ai nhận trước thắng: chuyển cuộc gọi RINGING -> ACCEPTED chỉ khi nó còn đổ chuông cho callee này, trong MỘT
   * lệnh cập nhật có điều kiện, nên hai tab nhận cùng lúc không thể cùng thắng. Trả về dòng đã cập nhật cho người
   * thắng và null cho người thua.
   */
  claimRinging: async (id: string, calleeId: string, at: Date = new Date()) => {
    const won = await prisma.callSession.updateMany({
      where: { id, calleeId, status: "RINGING" },
      data: { status: "ACCEPTED", answeredAt: at },
    });
    if (won.count === 0) return null;
    return prisma.callSession.findUnique({ where: { id } });
  },

  /**
   * Kết nối peer của một bên đã "connected". Báo ĐẦU TIÊN ghi `startedAt` (thời lượng hiện trong tin nhắn nhật ký
   * cuộc gọi tính từ đây); các báo sau (của phía kia, hoặc đàm phán lại sau khi vào lại phòng mở) chỉ đưa trạng thái
   * về ACTIVE và không dời `startedAt`. Dùng cập nhật có điều kiện nên hai báo đồng thời không thể cùng thắng.
   * Dòng đã ở trạng thái cuối (ENDED, MISSED, ...) không bao giờ bị đụng tới.
   */
  markConnected: async (id: string, at: Date = new Date()) => {
    const first = await prisma.callSession.updateMany({
      where: { id, startedAt: null, status: { in: ["ACCEPTED", "CONNECTING", "ACTIVE"] } },
      data: { status: "ACTIVE", startedAt: at },
    });
    if (first.count > 0) return { started: true };
    await prisma.callSession.updateMany({
      where: { id, status: { in: ["ACCEPTED", "CONNECTING"] } },
      data: { status: "ACTIVE" },
    });
    return { started: false };
  },

  /**
   * Cuộc gọi CHAT còn đang đổ chuông cho callee này, nếu có (mới nhất trước). Điện thoại được đánh thức bởi push
   * "đang gọi" kết nối sau khi chuông đã phát ra; nó hỏi hàm này.
   */
  findRingingChatCallForCallee: (calleeId: string, since: Date) =>
    prisma.callSession.findFirst({
      where: { calleeId, status: "RINGING", origin: "CHAT", createdAt: { gte: since } },
      orderBy: { createdAt: "desc" },
    }),

  /** Tìm cuộc gọi chưa kết thúc bất kỳ của một user (là người gọi hoặc người nhận) */
  findActiveCallForUser: (userId: string) =>
    prisma.callSession.findFirst({
      where: {
        OR: [{ callerId: userId }, { calleeId: userId }],
        status: {
          in: ["INITIATING", "RINGING", "ACCEPTED", "CONNECTING", "ACTIVE"],
        },
      },
    }),

  /** Lịch sử cuộc gọi của một cuộc trò chuyện */
  findByConversationId: (conversationId: string, take = 50) =>
    prisma.callSession.findMany({
      where: { conversationId },
      orderBy: { createdAt: "desc" },
      take,
    }),

  /** Cuộc gọi đang hoạt động/đổ chuông của một buổi tập (để tự vào khi gọi từ buổi tập) */
  findActiveByCoachingSession: (coachingSessionId: string) =>
    prisma.callSession.findFirst({
      where: {
        coachingSessionId,
        status: { in: ["RINGING", "ACCEPTED", "CONNECTING", "ACTIVE"] },
      },
    }),
};
