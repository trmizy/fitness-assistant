import { chatRepository } from "../repositories/chat.repository";
import { checkRelationship, getSession } from "../clients/user-service.client";

/**
 * Gọi từ cuộc trò chuyện: cả hai user phải là người tham gia cuộc trò chuyện
 * và không tài khoản nào bị vô hiệu hoá/chặn.
 * KHÔNG yêu cầu hợp đồng: hai user nhìn thấy nhau trong một cuộc trò chuyện thì gọi nhau được
 * (cùng chính sách với chat).
 */
export async function canInitiateCallFromChat(
  callerId: string,
  calleeId: string,
  conversationId: string,
  authToken: string,
): Promise<{ allowed: boolean; reason?: string }> {
  // Cả hai đều là người tham gia cuộc trò chuyện
  const [callerOk, calleeOk] = await Promise.all([
    chatRepository.isUserParticipant(conversationId, callerId),
    chatRepository.isUserParticipant(conversationId, calleeId),
  ]);
  if (!callerOk || !calleeOk) {
    return {
      allowed: false,
      reason: "Both users must be participants of this conversation",
    };
  }

  // Hỏi user-service xem có tài khoản nào bị vô hiệu hoá/chặn không
  try {
    const data = await checkRelationship({ userAId: callerId, userBId: calleeId, authToken });
    // blocked nghĩa là một trong hai tài khoản không hoạt động/bị chặn
    if (data.blocked) {
      return { allowed: false, reason: "One or both accounts are deactivated" };
    }
  } catch (err) {
    // Token của chính người gọi bị từ chối: 403 = auth-service nói CHÍNH tài khoản này bị khoá (trước đây hiện
    // "cannot verify status" nên giống như sự cố hệ thống); 401 = token lấy lúc kết nối đã hết hạn.
    const status = Number((err as any)?.response?.status ?? (err as any)?.status);
    if (status === 403) return { allowed: false, reason: "Your account is deactivated" };
    if (status === 401) return { allowed: false, reason: "Session expired" };
    // Fail closed: không kiểm tra được trạng thái tài khoản (user-service hoặc auth-service sập) thì không bắt đầu cuộc gọi.
    // Cho qua ở đây từng khiến tài khoản bị vô hiệu hoá/cấm vẫn gọi được lúc có sự cố.
    return { allowed: false, reason: "Cannot verify account status right now" };
  }

  return { allowed: true };
}

/**
 * Gọi từ buổi tập: buổi phải ở trạng thái CONFIRMED và chế độ ONLINE/HYBRID, người gọi phải là
 * một trong hai bên của buổi, và thời điểm hiện tại phải nằm trong khung giờ gọi.
 */
export async function canInitiateCallFromSession(
  callerId: string,
  coachingSessionId: string,
  authToken: string,
): Promise<{
  allowed: boolean;
  reason?: string;
  calleeId?: string;
  conversationId?: string;
}> {
  try {
    const session = await getSession(coachingSessionId, authToken);

    if (!session) return { allowed: false, reason: "Session not found" };
    if (session.status !== "CONFIRMED")
      return { allowed: false, reason: "Session is not confirmed" };
    if (session.sessionMode !== "ONLINE" && session.sessionMode !== "HYBRID") {
      return {
        allowed: false,
        reason: "Session mode must be ONLINE or HYBRID",
      };
    }

    // Người gọi phải là PT hoặc client của buổi này
    if (session.ptUserId !== callerId && session.clientUserId !== callerId) {
      return {
        allowed: false,
        reason: "You are not a participant of this session",
      };
    }

    // Khung giờ "phòng họp" ở đây phải khớp với user-service (booking.service.ts, ROOM_OPEN_BEFORE_MINUTES, mặc định
    // 15 phút): phòng mở trước giờ bắt đầu chừng đó và đóng cứng đúng lúc scheduledEndAt, không có thời gian đệm
    // (đang nói dở vẫn bị ngắt như cuộc gọi Meet/Teams thật). Dùng cùng tên biến môi trường để ops chỉ chỉnh một
    // con số, không để hai nơi lệch nhau. Đây là lớp phòng thủ thêm sau joinToken đã ký (chỉ được cấp trong cùng
    // khung giờ đó) nên không được CHẶT hơn khung giờ đã cấp token, kẻo token hợp lệ bị từ chối ở các lần vào lại.
    const roomOpenBeforeMs =
      Number(process.env.ROOM_OPEN_BEFORE_MINUTES ?? "15") * 60 * 1000;
    const now = Date.now();
    const windowStart =
      new Date(session.scheduledStartAt).getTime() - roomOpenBeforeMs;
    const windowEnd = new Date(session.scheduledEndAt).getTime();
    if (now < windowStart || now >= windowEnd) {
      return {
        allowed: false,
        reason: "Outside the call time window for this session",
      };
    }

    const calleeId =
      callerId === session.ptUserId ? session.clientUserId : session.ptUserId;

    return { allowed: true, calleeId };
  } catch {
    return { allowed: false, reason: "Failed to verify session" };
  }
}
