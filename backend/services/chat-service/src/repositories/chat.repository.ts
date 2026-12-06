import { PrismaClient } from "@prisma/client";

// Truy cập database (Prisma) cho cuộc trò chuyện và tin nhắn; call.repository dùng chung `prisma` này.
export const prisma = new PrismaClient();

export const chatRepository = {
  // ── Conversations ────────────────────────────────────────────
  findExistingDirectConversation: async (userAId: string, userBId: string) => {
    // Tìm cuộc trò chuyện DIRECT mà CẢ HAI user đều là người tham gia
    return prisma.conversation.findFirst({
      where: {
        type: "DIRECT",
        participants: { some: { userId: userAId } },
        AND: [{ participants: { some: { userId: userBId } } }],
      },
      include: {
        participants: true,
        messages: { take: 1, orderBy: { createdAt: "desc" } },
      },
    });
  },

  createDirectConversation: async (userAId: string, userBId: string) => {
    return prisma.conversation.create({
      data: {
        type: "DIRECT",
        participants: {
          create: [{ userId: userAId }, { userId: userBId }],
        },
      },
      include: { participants: true },
    });
  },

  /**
   * Lấy-hoặc-tạo cuộc trò chuyện DIRECT của hai user, an toàn khi hai bên chạy đua (PT bấm "Nhắn tin" và hook kích
   * hoạt hợp đồng, bấm đúp, webhook gửi lại): khoá advisory theo transaction, khoá theo cặp user đã sắp xếp, xếp
   * hàng các lời gọi nên chỉ một bên tạo dòng.
   */
  findOrCreateDirectConversation: async (userAId: string, userBId: string) => {
    const [a, b] = [userAId, userBId].sort();
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`direct-conversation:${a}:${b}`}))`;
      const existing = await tx.conversation.findFirst({
        where: {
          type: "DIRECT",
          participants: { some: { userId: userAId } },
          AND: [{ participants: { some: { userId: userBId } } }],
        },
        include: { participants: true, messages: { take: 1, orderBy: { createdAt: "desc" } } },
      });
      if (existing) return { conversation: existing, created: false };
      const conversation = await tx.conversation.create({
        data: { type: "DIRECT", participants: { create: [{ userId: userAId }, { userId: userBId }] } },
        include: { participants: true, messages: { take: 1, orderBy: { createdAt: "desc" } } },
      });
      return { conversation, created: true };
    });
  },

  findConversationsByUserId: async (userId: string) => {
    return prisma.conversation.findMany({
      where: {
        participants: { some: { userId } },
      },
      include: {
        participants: true,
        messages: { take: 1, orderBy: { createdAt: "desc" } },
      },
      // Cuộc trò chuyện chưa có tin nào (lastMessageAt NULL) xếp CUỐI, không phải đầu: cuộc trống không được
      // đứng trên cuộc có tin mới nhất.
      orderBy: [
        { lastMessageAt: { sort: "desc", nulls: "last" } },
        { createdAt: "desc" },
      ],
    });
  },

  findConversationById: async (id: string) => {
    return prisma.conversation.findUnique({
      where: { id },
      include: { participants: true },
    });
  },

  // ── Messages ─────────────────────────────────────────────────
  // Lấy cửa sổ theo thứ tự mới nhất trước, rồi trả về cũ nhất trước. `skip`/`take` phân trang từ tin mới nhất
  // (trang 1 = `take` tin mới nhất); `beforeId` thì trả `take` tin cũ hơn tin đó, vẫn đúng khi tin mới liên tục đến.
  findMessagesByConversationId: async (
    conversationId: string,
    {
      skip,
      take,
      beforeId,
    }: { skip: number; take: number; beforeId?: string },
  ) => {
    let olderThan: object = {};
    if (beforeId) {
      const anchor = await prisma.message.findFirst({
        where: { id: beforeId, conversationId },
        select: { createdAt: true, id: true },
      });
      if (!anchor) return [];
      olderThan = {
        OR: [
          { createdAt: { lt: anchor.createdAt } },
          { createdAt: anchor.createdAt, id: { lt: anchor.id } },
        ],
      };
    }
    const newestFirst = await prisma.message.findMany({
      where: { conversationId, ...olderThan },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: beforeId ? 0 : skip,
      take,
    });
    return newestFirst.reverse();
  },

  // Lưu tin nhắn và cập nhật lastMessageAt của cuộc trò chuyện trong cùng một transaction
  createMessage: async (
    conversationId: string,
    senderId: string,
    content: string,
  ) => {
    const [message] = await prisma.$transaction([
      prisma.message.create({
        data: { conversationId, senderId, content },
      }),
      prisma.conversation.update({
        where: { id: conversationId },
        data: { lastMessageAt: new Date() },
      }),
    ]);
    return message;
  },

  /**
   * Đăng tin nhắn với id do NƠI GỌI chọn, đúng một lần: gọi lần hai cùng id thì không lưu gì và trả null
   * (trùng khoá chính, mã P2002). Dùng cho các dòng hệ thống không được lặp khi thử lại / webhook gửi lại.
   */
  createMessageOnce: async (id: string, conversationId: string, senderId: string, content: string) => {
    try {
      const [message] = await prisma.$transaction([
        prisma.message.create({ data: { id, conversationId, senderId, content } }),
        prisma.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: new Date() } }),
      ]);
      return message;
    } catch (err: any) {
      if (err?.code === "P2002") return null;
      throw err;
    }
  },

  isUserParticipant: async (conversationId: string, userId: string) => {
    const row = await prisma.conversationParticipant.findUnique({
      where: { conversationId_userId: { conversationId, userId } },
    });
    return !!row;
  },

  // Đánh dấu đã đọc (ngay lúc này) mọi tin chưa đọc trong cuộc trò chuyện mà KHÔNG phải do `userId` gửi.
  // Dùng cột Message.readAt có sẵn, không cần cột mới.
  markConversationRead: async (conversationId: string, userId: string) => {
    const result = await prisma.message.updateMany({
      where: { conversationId, readAt: null, senderId: { not: userId } },
      data: { readAt: new Date() },
    });
    return result.count;
  },
};
