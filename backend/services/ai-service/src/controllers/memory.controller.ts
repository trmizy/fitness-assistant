import { Request, Response, NextFunction } from "express";
import { conversationRepository } from "../repositories/conversation.repository";
import { formatSuccessResponse, formatErrorResponse } from "../errors/api-error";

// "Bộ nhớ" AI của người dùng (memory): xem danh sách và xoá. Xoá yêu cầu memory thuộc về chính người dùng (không thuộc về mình hoặc không tồn tại đều là 404).
export const memoryController = {
  async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    const { userId } = req.context;

    try {
      const memories = await conversationRepository.findMemoriesByUser(userId);
      res.json(formatSuccessResponse({ memories }));
    } catch (err) {
      next(err);
    }
  },

  async remove(req: Request, res: Response, next: NextFunction): Promise<void> {
    const { userId } = req.context;
    const { memoryId } = req.params;

    try {
      const memory = await conversationRepository.findMemoryById(memoryId);
      // Memory không tồn tại và memory của người khác trả CÙNG một phản hồi (404), để không dò được id nào đang tồn tại.
      if (!memory || memory.userId !== userId) {
        res
          .status(404)
          .json(
            formatErrorResponse(
              "MEMORY_NOT_FOUND",
              `Memory ${memoryId} not found`,
            ),
          );
        return;
      }
      await conversationRepository.deleteUserMemory(memoryId);
      res.json(formatSuccessResponse({ memoryId, deleted: true }));
    } catch (err) {
      next(err);
    }
  },
};
