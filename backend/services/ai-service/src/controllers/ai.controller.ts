import { Request, Response, NextFunction } from "express";
import {
  logger,
  aiCoachQueriesTotal,
  aiCoachQueryDuration,
} from "@gym-coach/shared";
import { ragService } from "../services/rag.service";
import { streamPacing } from "../config/stream-pacing";
import { conversationService } from "../services/conversation.service";
import {
  ApiError,
  LlmError,
  LlmGenerationError,
  formatSuccessResponse,
  formatErrorResponse,
} from "../errors/api-error";
import type {
  AskRequest,
  FeedbackRequest,
  GenerateWorkoutRequest,
} from "../schemas/ai.schemas";

// Controller chat AI: ask (trả JSON), askStream (SSE), lịch sử hội thoại, feedback, sinh workout nhanh. Danh tính lấy từ req.context (requireAuth); lỗi LLM được đổi thành 503/502 chung, không lộ chi tiết hạ tầng.
export const aiController = {
  async ask(req: Request, res: Response, next: NextFunction): Promise<void> {
    const startTime = Date.now();
    // userId được requireAuth đảm bảo
    const { userId, authorizationHeader } = req.context;
    const { question, sessionId } = req.body as AskRequest;

    try {
      const result = await ragService.rag(
        question,
        userId,
        authorizationHeader,
        sessionId,
      );

      aiCoachQueriesTotal.inc({ status: "success" });
      aiCoachQueryDuration.observe((Date.now() - startTime) / 1000);

      res.json(formatSuccessResponse(result));
    } catch (err) {
      aiCoachQueriesTotal.inc({ status: "failure" });
      aiCoachQueryDuration.observe((Date.now() - startTime) / 1000);

      if (err instanceof LlmError) {
        // Trả 503 có cấu trúc: KHÔNG lộ chi tiết hạ tầng cho client.
        res
          .status(503)
          .json(
            formatErrorResponse(
              "LLM_UNAVAILABLE",
              "AI service is temporarily unavailable. Please try again shortly.",
            ),
          );
        return;
      }
      logger.error({ err, userId }, "Error in /ai/ask");
      next(err);
    }
  },

  // Chat dạng stream (SSE). Có heartbeat khi chờ model và có thể chia nhỏ câu trả lời để tạo hiệu ứng gõ chữ, tuỳ transport (xem config/stream-pacing.ts).
  async askStream(
    req: Request,
    res: Response,
    _next: NextFunction,
  ): Promise<void> {
    const startTime = Date.now();
    const { userId, authorizationHeader } = req.context;
    const { question, sessionId } = req.body as AskRequest;

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    // Dùng res.on('close'), KHÔNG dùng req.on('close'). Sự kiện close của req bắn gần như ngay khi client HTTP đóng nửa ghi sau khi gửi xong body (hành vi TCP bình thường), điều đó KHÔNG có nghĩa trình duyệt đã ngắt kết nối. res.close chỉ bắn khi kết nối response thật sự mất.
    let clientDisconnected = false;
    res.on("close", () => {
      clientDisconnected = true;
    });

    const sendEvent = (
      type: string,
      payload?: Record<string, unknown>,
    ): void => {
      if (!clientDisconnected && !res.writableEnded && !res.destroyed) {
        res.write(`data: ${JSON.stringify({ type, ...payload })}\n\n`);
      }
    };

    // Heartbeat comment SSE trong lúc câu trả lời được chuẩn bị, để proxy có timeout rảnh (CloudFront đứng trước stream-lambda.ts) không bao giờ thấy origin im lặng trong lúc gọi model. Chỉ cho transport live: xem config/stream-pacing.ts.
    const pacing = streamPacing();
    const heartbeat = pacing
      ? setInterval(() => {
          if (!clientDisconnected && !res.writableEnded && !res.destroyed) {
            res.write(": ping\n\n");
          }
        }, pacing.heartbeatMs)
      : undefined;

    try {
      let result: Awaited<ReturnType<typeof ragService.rag>>;
      try {
        result = await ragService.rag(
          question,
          userId,
          authorizationHeader,
          sessionId,
          (message) => sendEvent("status", { message }),
        );
      } finally {
        if (heartbeat) clearInterval(heartbeat);
      }

      aiCoachQueriesTotal.inc({ status: "success" });
      aiCoachQueryDuration.observe((Date.now() - startTime) / 1000);

      // Stream câu trả lời thành các đoạn nhỏ để tạo hiệu ứng gõ chữ trên trình duyệt. Đây là nhịp UX có chủ đích: LLM trả cả câu trả lời một lần, nên chia đoạn với khoảng ngắn để React không nhận mọi thứ trong một batch và render chữ cuối mà không có animation.
      // Sau transport có đệm (Lambda + API Gateway) thì bỏ qua nhịp này: client dù sao cũng nhận response trọn một lần: xem config/stream-pacing.ts.
      const answer = result.answer;
      if (!pacing) {
        if (answer) sendEvent("token", { content: answer });
      } else {
        const tokenTick = (ms: number): Promise<void> =>
          new Promise((r) => setTimeout(r, ms));
        for (let i = 0; i < answer.length; i += pacing.chunkSize) {
          if (clientDisconnected) break;
          sendEvent("token", { content: answer.slice(i, i + pacing.chunkSize) });
          await tokenTick(pacing.intervalMs);
        }
      }

      sendEvent("done", {
        structuredBlocks: result.structuredBlocks,
        conversationId: result.conversationId,
        sessionId: result.sessionId,
        evidenceUsed: result.evidenceUsed ?? [],
        adjustmentReasons: result.adjustmentReasons ?? [],
        safetyNotes: result.safetyNotes ?? [],
        timing: result.timing,
        fallbackReason: result.fallbackReason,
      });
    } catch (err) {
      aiCoachQueriesTotal.inc({ status: "failure" });
      aiCoachQueryDuration.observe((Date.now() - startTime) / 1000);

      // Phải kiểm SESSION_NOT_FOUND trước kiểm LlmError bên dưới: LlmError kế thừa ApiError, nên kiểm ApiError chung phải đứng sau nó, không phải trước, để không phân loại nhầm lỗi LLM.
      if (err instanceof ApiError && err.code === "SESSION_NOT_FOUND") {
        sendEvent("error", { message: err.message });
      } else if (err instanceof LlmError) {
        sendEvent("error", {
          message:
            "AI service is temporarily unavailable. Please try again shortly.",
        });
      } else {
        logger.error({ err, userId }, "Error in /ai/ask/stream");
        sendEvent("error", {
          message: "An unexpected error occurred. Please try again.",
        });
      }
    } finally {
      if (!res.writableEnded && !res.destroyed) res.end();
    }
  },

  // Lịch sử hội thoại của chính người dùng (theo req.context.userId), có phân trang.
  async getConversations(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;
    // limit đã được middleware validateQuery parse và kiểm
    const limit = Number(req.query["limit"]) || 10;

    try {
      const result = await conversationService.getConversations(userId, limit);
      res.json(formatSuccessResponse(result));
    } catch (err) {
      logger.error({ err, userId }, "Error fetching conversations");
      next(err);
    }
  },

  // Ghi feedback (+1/-1) cho một hội thoại theo conversationId trong body. Chủ hội thoại là người đã xác thực
  // (req.context.userId do requireAuth gán), không bao giờ lấy từ body; hội thoại của người khác hoặc không tồn tại -> 404.
  async submitFeedback(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { conversationId, feedback } = req.body as FeedbackRequest;
    const userId = req.context?.userId;

    try {
      const result = await conversationService.submitFeedback(
        userId,
        conversationId,
        feedback,
      );
      res.json(result);
    } catch (err) {
      // 401/404 là kết quả nghiệp vụ bình thường, không phải lỗi hệ thống: chỉ log lỗi thật.
      if (!(err instanceof ApiError)) logger.error({ err, userId }, "Error saving feedback");
      next(err);
    }
  },

  // Thống kê feedback tổng cho CẢ hệ thống (không lọc theo người dùng); route chỉ yêu cầu đã đăng nhập.
  async getFeedbackStats(
    _req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const stats = await conversationService.getFeedbackStats();
      res.json(formatSuccessResponse(stats));
    } catch (err) {
      logger.error({ err }, "Error fetching feedback stats");
      next(err);
    }
  },

  // Sinh một buổi workout nhanh bằng LLM (cùng bucket "ai-expensive" ở route). Lỗi LLM -> 503, đầu ra sai cấu trúc -> 502.
  async generateWorkout(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const params = req.body as GenerateWorkoutRequest;

    try {
      const result = await conversationService.generateWorkout(params);
      res.json(formatSuccessResponse(result));
    } catch (err) {
      if (err instanceof LlmError) {
        res
          .status(503)
          .json(
            formatErrorResponse(
              "LLM_UNAVAILABLE",
              "AI service is temporarily unavailable. Please try again shortly.",
            ),
          );
        return;
      }
      if (err instanceof LlmGenerationError) {
        res
          .status(502)
          .json(
            formatErrorResponse(
              "LLM_GENERATION_FAILED",
              "AI returned invalid structured output. Please retry.",
            ),
          );
        return;
      }
      logger.error({ err }, "Error generating workout");
      next(err);
    }
  },
};
