import { Request, Response, NextFunction } from "express";
import { formatSuccessResponse, formatErrorResponse } from "../errors/api-error";
import { adviseGoal, goalAdviceRequestSchema } from "../services/goal-advice.service";

/** POST /ai/goal-advice { wish?, inputs? } — AI chọn và giải thích một mục tiêu trong các mục tiêu an toàn. Chỉ đọc. */
export const goalAdviceController = {
  async advise(req: Request, res: Response, next: NextFunction): Promise<void> {
    const parsed = goalAdviceRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(formatErrorResponse("VALIDATION_ERROR", "Nội dung gửi lên không hợp lệ (mong muốn tối đa 300 ký tự)."));
      return;
    }
    try {
      const userId = (req as any).context?.userId as string;
      res.json(formatSuccessResponse(await adviseGoal(userId, req.headers.authorization, parsed.data)));
    } catch (err) {
      next(err);
    }
  },
};
