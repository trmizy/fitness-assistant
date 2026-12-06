import { logger } from "@gym-coach/shared";
import { prisma } from "../repositories/prisma";
import { maybeAutoTriggerInBodyReassessment, type ReassessmentTriggerResult } from "./inbody-reassessment.service";

/**
 * Adaptive Cycle Evaluation — đánh giá lại theo lịch/tự động (2026-09-07,
 * docs/agentic-fitness/01_NUTRITION_AGENT_TOOLS_PLAN.md, phase E). Về cấu trúc phản
 * chiếu mẫu sweep-job của workout-reminder.service.ts (`setInterval` thường, cờ chống
 * chồng `running` ở mức module, cô lập lỗi theo từng người dùng, một object `deps` có
 * thể tiêm để test) — không phải mẫu mới trong codebase, đây là service thứ ba cần nó.
 *
 * Cố ý KHÔNG thêm logic quyết định hay chặn riêng nào. Đây chỉ là một TRIGGER mới cho
 * pipeline inbody-reassessment.service.ts sẵn có (cổng cooldown, chỉ thông báo khi có
 * hành động được, claim thông báo-một-lần nguyên tử — tất cả đã được xây và test cho
 * trigger "InBody mới") — gọi ở đây với trigger="SCHEDULED" để hai đường dùng chung
 * mọi cổng và mọi bảo đảm claim thông báo, và chỉ VĂN BẢN thông báo khác (không bao giờ
 * nói "dựa trên InBody mới nhất" cho một lần chạy định kỳ không thật sự do InBody kích hoạt).
 *
 * Khoảng sweep cố ý thô (mặc định 24 giờ) — cổng "đừng spam" thật là cooldown bên trong
 * maybeAutoTriggerInBodyReassessment (plateauWindowWeeks, theo thang tuần), không phải
 * khoảng này; kiểm tra thường hơn mỗi ngày chỉ làm thêm các lần đọc DB gần như no-op,
 * không đánh giá sớm hơn, vì không gì đến hạn nhanh hơn cooldown cho phép.
 */

const SWEEP_INTERVAL_MS = Number(process.env.CYCLE_EVALUATION_SWEEP_INTERVAL_MS ?? 24 * 60 * 60 * 1000);
const BATCH_SIZE = 200;

export interface CycleEvaluationSweepDeps {
  findActiveCycleUserIds: (limit: number) => Promise<string[]>;
  maybeAutoTrigger: (userId: string) => Promise<ReassessmentTriggerResult>;
}

export const defaultCycleEvaluationSweepDeps: CycleEvaluationSweepDeps = {
  findActiveCycleUserIds: async (limit) => {
    const rows = await prisma.trainingCycle.findMany({
      where: { status: "ACTIVE", archivedAt: null },
      select: { userId: true },
      distinct: ["userId"],
      take: limit,
    });
    return rows.map((r) => r.userId);
  },
  maybeAutoTrigger: (userId) => maybeAutoTriggerInBodyReassessment(userId, "SCHEDULED"),
};

let running = false;

export function startCycleEvaluationSweepJob(): void {
  logger.info(`Cycle evaluation sweep job started (interval: ${Math.round(SWEEP_INTERVAL_MS / 3_600_000)} hr)`);
  setInterval(() => {
    void runCycleEvaluationSweep();
  }, SWEEP_INTERVAL_MS);
}

export async function runCycleEvaluationSweep(
  deps: CycleEvaluationSweepDeps = defaultCycleEvaluationSweepDeps,
): Promise<{ scanned: number; triggered: number }> {
  if (running) {
    logger.info("[CycleEvaluationSweep] Previous run still in progress — skipping tick");
    return { scanned: 0, triggered: 0 };
  }
  running = true;
  try {
    const userIds = await deps.findActiveCycleUserIds(BATCH_SIZE);
    let triggered = 0;
    for (const userId of userIds) {
      try {
        const result = await deps.maybeAutoTrigger(userId);
        if (result.triggered) triggered += 1;
      } catch (err) {
        // Cô lập theo từng người dùng — một lỗi không bao giờ dừng phần còn lại của lô.
        logger.warn({ err: (err as Error).message, userId }, "[CycleEvaluationSweep] user failed");
      }
    }
    if (userIds.length > 0) {
      logger.info(`[CycleEvaluationSweep] Scanned ${userIds.length}, triggered ${triggered}`);
    }
    return { scanned: userIds.length, triggered };
  } finally {
    running = false;
  }
}
