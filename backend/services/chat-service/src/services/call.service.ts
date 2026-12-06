import { CallStatus, CallType, CallOrigin, type CallSession } from "@prisma/client";
import { callRepository } from "../repositories/call.repository";

/**
 * Một phòng của buổi tập online có thể sống tối đa bao lâu: phòng mở trước buổi 15 phút, buổi kéo dài tối đa
 * 4 giờ. Mặc định 6 giờ (đổi bằng SESSION_ROOM_MAX_AGE_HOURS). Dòng cuộc gọi SESSION cũ hơn mức này không còn là một phòng nữa.
 */
const SESSION_ROOM_MAX_AGE_MS = Number(process.env.SESSION_ROOM_MAX_AGE_HOURS ?? "6") * 60 * 60 * 1000;

/** Dòng phòng không ai kết thúc (thông báo "buổi đã xong" của user-service không bao giờ tới). */
export function isAbandonedRoomCall(
  call: { origin: CallOrigin | string; createdAt: Date },
  now: number = Date.now(),
): boolean {
  return call.origin === "SESSION" && now - call.createdAt.getTime() > SESSION_ROOM_MAX_AGE_MS;
}

/**
 * Cuộc gọi thực sự đang giữ user này bận, nếu có. Dòng phòng không bao giờ tự kết thúc khi người trong phòng rời đi,
 * nên dòng sống lâu hơn buổi tập từng khiến cả hai mãi báo "already in a call"; ở đây nó bị kết thúc thay vì được tin.
 * Lặp tối đa 5 lần để dọn lần lượt các dòng bỏ hoang.
 */
async function findBlockingCall(userId: string) {
  for (let i = 0; i < 5; i++) {
    const call = await callRepository.findActiveCallForUser(userId);
    if (!call || !isAbandonedRoomCall(call)) return call;
    await callRepository.updateStatus(call.id, CallStatus.ENDED, {
      endedAt: new Date(),
      endReason: "room_abandoned",
    });
  }
  return callRepository.findActiveCallForUser(userId);
}

export const callService = {
  // Tạo cuộc gọi mới ở trạng thái RINGING. Trả { error } khi tự gọi mình hoặc một trong hai bên đang bận,
  // { existingCall } khi vào lại phòng của chính buổi tập đó.
  async initiateCall(data: {
    conversationId?: string;
    callerId: string;
    calleeId: string;
    callType: CallType;
    origin?: CallOrigin;
    coachingSessionId?: string;
  }) {
    // Không bao giờ gọi cho chính mình (trước đây làm đổ chuông các tab của chính người gọi và để lại dòng "nhỡ" trong chat).
    if (data.callerId === data.calleeId) return { error: "You cannot call yourself" };

    // Vào lại (hoặc là người đến thứ hai) phòng của CHÍNH buổi tập này thì không được vướng kiểm tra bận ở dưới:
    // dòng của phòng mở cố ý giữ "active" sau khi có người rời (xem call:leave_room), nên chính tài khoản đang
    // vào lại luôn bị findActiveCallForUser thấy là đã tham gia dòng này. Kiểm tra trước và trả luôn: dù là người
    // gọi ban đầu quay lại hay người nhận đến lần đầu hay lần thứ năm, đó vẫn là cùng một dòng, không phải cuộc gọi mới.
    if (data.origin === "SESSION" && data.coachingSessionId) {
      const existing = await callRepository.findActiveByCoachingSession(
        data.coachingSessionId,
      );
      if (existing) {
        return { existingCall: existing };
      }
    }

    // Kiểm tra hai bên có đang bận một cuộc gọi khác, không liên quan không (phần vào lại phòng của chính buổi này đã xử lý ở trên).
    const [callerBusy, calleeBusy] = await Promise.all([
      findBlockingCall(data.callerId),
      findBlockingCall(data.calleeId),
    ]);

    if (callerBusy) {
      return { error: "You are already in a call" };
    }
    if (calleeBusy) {
      return { error: "User is busy" };
    }

    const call = await callRepository.create({
      conversationId: data.conversationId,
      callerId: data.callerId,
      calleeId: data.calleeId,
      callType: data.callType,
      status: CallStatus.RINGING,
      origin: data.origin || CallOrigin.CHAT,
      coachingSessionId: data.coachingSessionId,
    });

    return { call };
  },

  // Người nhận chấp nhận cuộc gọi; chỉ đúng callee mới được
  async acceptCall(callSessionId: string, userId: string): Promise<{ call?: CallSession; error?: string; alreadyHandled?: boolean }> {
    const call = await callRepository.findById(callSessionId);
    if (!call) return { error: "Call not found" };
    if (call.calleeId !== userId) return { error: "Not authorized" };

    // Ai nhận trước thắng. Cuộc gọi mà người KHÁC (tab khác của cùng callee) đã nhận thì báo "đã nhận ở nơi khác";
    // cuộc gọi đã huỷ/nhỡ/kết thúc thì chỉ là không còn đổ chuông.
    const lost = (status?: CallStatus) => ({
      error: "Call is no longer ringing",
      alreadyHandled: status === CallStatus.ACCEPTED || status === CallStatus.CONNECTING || status === CallStatus.ACTIVE,
    });
    if (call.status !== CallStatus.RINGING) return lost(call.status);

    // Kiểm tra trên chỉ là đường nhanh; chính lệnh cập nhật có điều kiện này mới làm cho việc nhận cuộc gọi nguyên tử.
    const claimed = await callRepository.claimRinging(callSessionId, userId);
    if (!claimed) return lost((await callRepository.findById(callSessionId))?.status);
    return { call: claimed };
  },

  // Người nhận từ chối khi cuộc gọi còn đổ chuông
  async rejectCall(callSessionId: string, userId: string) {
    const call = await callRepository.findById(callSessionId);
    if (!call) return { error: "Call not found" };
    if (call.calleeId !== userId) return { error: "Not authorized" };
    if (call.status !== CallStatus.RINGING)
      return { error: "Call is no longer ringing" };

    const updated = await callRepository.updateStatus(
      callSessionId,
      CallStatus.REJECTED,
      {
        endedAt: new Date(),
        endReason: "rejected",
      },
    );
    return { call: updated };
  },

  // Người gọi huỷ cuộc gọi khi còn đang khởi tạo/đổ chuông
  async cancelCall(callSessionId: string, userId: string) {
    const call = await callRepository.findById(callSessionId);
    if (!call) return { error: "Call not found" };
    if (call.callerId !== userId) return { error: "Not authorized" };
    if (
      call.status !== CallStatus.RINGING &&
      call.status !== CallStatus.INITIATING
    ) {
      return { error: "Call cannot be cancelled in current state" };
    }

    const updated = await callRepository.updateStatus(
      callSessionId,
      CallStatus.CANCELLED,
      {
        endedAt: new Date(),
        endReason: "cancelled",
      },
    );
    return { call: updated };
  },

  // Một trong hai bên kết thúc cuộc gọi đang diễn ra (ACCEPTED / CONNECTING / ACTIVE)
  async endCall(callSessionId: string, userId: string, reason?: string) {
    const call = await callRepository.findById(callSessionId);
    if (!call) return { error: "Call not found" };
    if (call.callerId !== userId && call.calleeId !== userId)
      return { error: "Not authorized" };

    const activeStates: CallStatus[] = [
      CallStatus.ACCEPTED,
      CallStatus.CONNECTING,
      CallStatus.ACTIVE,
    ];
    if (!activeStates.includes(call.status)) {
      return { error: "Call is not in an active state" };
    }

    const updated = await callRepository.updateStatus(
      callSessionId,
      CallStatus.ENDED,
      {
        endedAt: new Date(),
        endReason: reason || "hangup",
      },
    );
    return { call: updated };
  },

  // Đánh dấu nhỡ, chỉ khi cuộc gọi vẫn đang đổ chuông
  async markMissed(callSessionId: string) {
    const call = await callRepository.findById(callSessionId);
    if (!call || call.status !== CallStatus.RINGING) return null;

    return callRepository.updateStatus(callSessionId, CallStatus.MISSED, {
      endedAt: new Date(),
      endReason: "no_answer",
    });
  },

  /**
   * Buổi open-room: dòng CallSession còn sót của một buổi tập vừa hết khung giờ (theo sweep đóng phòng của
   * user-service) bị ép kết thúc ở đây. Việc xử lý thực tế đã xảy ra mà phía này không được báo, và một dòng
   * ACTIVE/CONNECTING cũ sẽ nằm mãi, bị findActiveCallForUser tính nhầm là "already in a call" ở một buổi SAU không
   * liên quan của cùng PT hoặc client (vd đặt lịch liền nhau). Không do user nào uỷ quyền: đây là lời gọi dọn dẹp
   * nội bộ/hệ thống, không bên nào tự kích hoạt được.
   */
  async endCallsForCoachingSession(coachingSessionId: string, reason: string) {
    const call = await callRepository.findActiveByCoachingSession(coachingSessionId);
    if (!call) return null;
    return callRepository.updateStatus(call.id, CallStatus.ENDED, {
      endedAt: new Date(),
      endReason: reason,
    });
  },

  async markFailed(callSessionId: string, reason: string) {
    const call = await callRepository.findById(callSessionId);
    if (!call) return null;

    return callRepository.updateStatus(callSessionId, CallStatus.FAILED, {
      endedAt: new Date(),
      endReason: reason,
    });
  },

  async setConnecting(callSessionId: string) {
    return callRepository.updateStatus(callSessionId, CallStatus.CONNECTING);
  },

  /**
   * Gọi khi kết nối WebRTC của một bên báo "connected" (`call:connected`). Chỉ caller/callee của chính cuộc gọi
   * mới được tính; xem callRepository.markConnected về quy tắc người báo đầu tiên thắng.
   */
  async markConnected(callSessionId: string, userId: string) {
    const call = await callRepository.findById(callSessionId);
    if (!call) return { error: "Call not found" };
    if (call.callerId !== userId && call.calleeId !== userId) return { error: "Not authorized" };
    return callRepository.markConnected(callSessionId);
  },

  async setActive(callSessionId: string) {
    return callRepository.updateStatus(callSessionId, CallStatus.ACTIVE, {
      startedAt: new Date(),
    });
  },

  async findById(callSessionId: string) {
    return callRepository.findById(callSessionId);
  },

  async findActiveCallForUser(userId: string) {
    return callRepository.findActiveCallForUser(userId);
  },
};
