import { prisma } from "./chat.repository";
import type { CallSessionEvidenceRow } from "../routes/internal-evidence.routes";

/** Chỉ đọc. Chỉ chọn đúng các trường bằng chứng (không bao giờ lấy cuộc trò chuyện hay nội dung tin nhắn). */
export const internalEvidenceRepository = {
  findCallSessionsByCoachingSession: (coachingSessionId: string, take: number): Promise<CallSessionEvidenceRow[]> =>
    prisma.callSession.findMany({
      where: { coachingSessionId },
      select: { id: true, status: true, startedAt: true, answeredAt: true, endedAt: true, endReason: true, callerId: true, calleeId: true, origin: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take,
    }),
};
