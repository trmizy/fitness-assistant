import { Response } from "express";
import { logger } from "@gym-coach/shared";
import { CallType, CallOrigin } from "@prisma/client";
import { callService } from "../services/call.service";
import {
  canInitiateCallFromChat,
  canInitiateCallFromSession,
} from "../services/call.policy";
import { chatRepository } from "../repositories/chat.repository";
import type { AuthRequest } from "../middleware/auth.middleware";
import { callErrorText } from "../utils/callErrors";

// REST báo hiệu cuộc gọi (tạo / nhận / kết thúc). Cuộc gọi thời gian thực vẫn đi qua socket (socket/call.handler.ts).
// Đổi chuỗi lỗi của tầng service thành mã HTTP gọn (conflict 409, forbidden 403, not found 404, còn lại 400).
function mapServiceError(err: string): { status: number; message: string } {
  if (/already in a call/i.test(err)) return { status: 409, message: callErrorText(err) };
  if (/busy/i.test(err)) return { status: 409, message: callErrorText(err) };
  if (/not authorized/i.test(err)) return { status: 403, message: callErrorText(err) };
  if (/not found/i.test(err)) return { status: 404, message: callErrorText(err) };
  if (/no longer ringing|cannot be cancelled|not in an active state/i.test(err))
    return { status: 409, message: callErrorText(err) };
  return { status: 400, message: callErrorText(err) };
}

export const callController = {
  // POST /chat/calls
  // Body: { receiverId, callType: 'VOICE'|'VIDEO', conversationId?, coachingSessionId?, origin? }
  // Người gọi luôn là user đã xác thực (req.user), không lấy từ body.
  async create(req: AuthRequest, res: Response) {
    try {
      const callerId = req.user?.id;
      if (!callerId) return res.status(401).json({ error: callErrorText("Unauthorized") });

      const {
        receiverId,
        callType,
        conversationId,
        coachingSessionId,
        origin,
      } = req.body || {};
      const calleeId = receiverId;
      const type = (callType || "").toString().toUpperCase();
      if (!calleeId)
        return res.status(400).json({ error: callErrorText("receiverId is required") });
      if (!["VOICE", "VIDEO"].includes(type)) {
        return res
          .status(400)
          .json({ error: callErrorText("callType must be 'VOICE' or 'VIDEO'") });
      }

      const callOrigin: CallOrigin =
        origin === "SESSION" ? CallOrigin.SESSION : CallOrigin.CHAT;
      const authToken = (req.headers.authorization || "").replace(
        /^Bearer\s+/i,
        "",
      );

      // Cổng phân quyền, không chỉ "người gọi là user đã đăng nhập": hoặc giữa hai người có cuộc trò chuyện thật,
      // hoặc có buổi tập online đã xác nhận và đang trong khung giờ.
      if (callOrigin === CallOrigin.CHAT) {
        // Ưu tiên id cuộc trò chuyện do client gửi (vẫn được kiểm tra thành viên ở policy bên dưới); không có thì tự tìm.
        let convId = conversationId;
        if (!convId) {
          const existing = await chatRepository.findExistingDirectConversation(
            callerId,
            calleeId,
          );
          convId = existing?.id;
        }
        if (!convId) {
          return res
            .status(403)
            .json({ error: callErrorText("No conversation between caller and receiver") });
        }
        const verdict = await canInitiateCallFromChat(
          callerId,
          calleeId,
          convId,
          authToken,
        );
        if (!verdict.allowed)
          return res
            .status(403)
            .json({ error: callErrorText(verdict.reason || "Not allowed") });

        const result = await callService.initiateCall({
          conversationId: convId,
          callerId,
          calleeId,
          callType: type as CallType,
          origin: callOrigin,
        });
        if (result.error) {
          const mapped = mapServiceError(result.error);
          return res.status(mapped.status).json({ error: mapped.message });
        }
        return res
          .status(201)
          .json({ call: result.call ?? result.existingCall });
      }

      // Cuộc gọi từ buổi tập (SESSION)
      if (!coachingSessionId) {
        return res.status(400).json({
          error: callErrorText("coachingSessionId is required for session-origin calls"),
        });
      }
      const sessionVerdict = await canInitiateCallFromSession(
        callerId,
        coachingSessionId,
        authToken,
      );
      if (!sessionVerdict.allowed)
        return res
          .status(403)
          .json({ error: callErrorText(sessionVerdict.reason || "Not allowed") });
      const result = await callService.initiateCall({
        callerId,
        calleeId: sessionVerdict.calleeId || calleeId,
        callType: type as CallType,
        origin: callOrigin,
        coachingSessionId,
      });
      if (result.error) {
        const mapped = mapServiceError(result.error);
        return res.status(mapped.status).json({ error: mapped.message });
      }
      return res.status(201).json({ call: result.call ?? result.existingCall });
    } catch (error: any) {
      logger.error(error, "Create call error");
      return res.status(500).json({ error: callErrorText("Failed to create call") });
    }
  },

  // PATCH /chat/calls/:id/accept
  async accept(req: AuthRequest, res: Response) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ error: callErrorText("Unauthorized") });
      const result = await callService.acceptCall(req.params.id, userId);
      if (result.error) {
        const mapped = mapServiceError(result.error);
        return res.status(mapped.status).json({ error: mapped.message });
      }
      return res.json({ call: result.call });
    } catch (error: any) {
      logger.error(error, "Accept call error");
      return res.status(500).json({ error: callErrorText("Failed to accept call") });
    }
  },

  // PATCH /chat/calls/:id/end
  async end(req: AuthRequest, res: Response) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ error: callErrorText("Unauthorized") });
      const reason = req.body?.reason;
      // Cuộc gọi còn đang RINGING (callee chưa nghe) thì coi là huỷ (người gọi) hoặc từ chối (người nhận);
      // còn lại là dập máy thật của cuộc gọi đang diễn ra.
      const current = await callService.findById(req.params.id);
      if (!current) return res.status(404).json({ error: callErrorText("Call not found") });
      let result: any;
      if (current.status === "RINGING" || current.status === "INITIATING") {
        result =
          current.callerId === userId
            ? await callService.cancelCall(req.params.id, userId)
            : await callService.rejectCall(req.params.id, userId);
      } else {
        result = await callService.endCall(req.params.id, userId, reason);
      }
      if (result.error) {
        const mapped = mapServiceError(result.error);
        return res.status(mapped.status).json({ error: mapped.message });
      }
      return res.json({ call: result.call });
    } catch (error: any) {
      logger.error(error, "End call error");
      return res.status(500).json({ error: callErrorText("Failed to end call") });
    }
  },
};
