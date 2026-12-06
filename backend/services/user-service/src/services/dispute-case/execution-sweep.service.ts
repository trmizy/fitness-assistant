import { logger } from "@gym-coach/shared";
import { isShuttingDown, trackJob } from "../../lifecycle";
import { executionService } from "./execution.service";
import { executionEnabled } from "./flags";

/**
 * Bên gọi mà `reconcileStale` chưa từng có: một hồ sơ bị bỏ ở EXECUTING (tiến trình chết giữa lúc bắt đầu và BUSINESS_DONE) được một sweep định kỳ nhặt lên, cùng mẫu với session-settlement-sweep.service.ts:
 * cờ `running` cấp module chống tick chồng, mỗi hồ sơ lỗi được cô lập, không claim mới khi tiến trình đang tắt.
 *
 * Ở đây không quyết gì mới. reconcileExecution đọc trạng thái THẬT trước rồi hoặc vào lại lõi phán quyết (compare-and-set từ DISPUTED chặn ghi đôi), ghi BUSINESS_DONE, hoặc giao hồ sơ cho một người (NEEDS_HUMAN);
 * không bao giờ là thử lại mù quáng. Toàn bộ đường này nằm sau cờ thực thi fail-closed (reconcileStale trả [] khi cờ không hiệu lực), nên ngoài môi trường test cô lập, sweep không làm gì.
 */
export const SWEEP_ACTOR = { id: "system:dispute-execution-sweep", role: "ADMIN" } as const;

const INTERVAL_MS = Number(process.env.DISPUTE_EXECUTION_SWEEP_INTERVAL_MS ?? 60 * 1000);
/** Một hồ sơ được coi là cũ sau khi EXECUTING chừng này thời gian (mặc định của executionService.reconcileStale). */
const STALE_MS = Number(process.env.DISPUTE_EXECUTION_STALE_MS ?? 60 * 1000);

let running = false;

export async function runDisputeExecutionSweep(opts: { staleMs?: number } = {}): Promise<{ scanned: number; results: Array<{ caseId: string; result: unknown }> }> {
  if (running || isShuttingDown()) return { scanned: 0, results: [] };
  if (!executionEnabled()) return { scanned: 0, results: [] };
  running = true;
  try {
    const results = await executionService.reconcileStale({ ...SWEEP_ACTOR }, opts.staleMs ?? STALE_MS);
    if (results.length) logger.info({ cases: results.length }, "[DisputeExecutionSweep] reconciled stale EXECUTING cases");
    return { scanned: results.length, results };
  } catch (e) {
    logger.error({ message: (e as Error)?.message?.slice(0, 300) }, "[DisputeExecutionSweep] sweep failed");
    return { scanned: 0, results: [] };
  } finally {
    running = false;
  }
}

/** Starts the periodic job; returns the function that stops it (graceful shutdown). */
export function startDisputeExecutionSweepJob(): () => void {
  logger.info(`Dispute execution sweep job started (interval: ${Math.round(INTERVAL_MS / 1000)} s)`);
  const timer = setInterval(() => {
    void trackJob(runDisputeExecutionSweep());
  }, INTERVAL_MS);
  return () => clearInterval(timer);
}
