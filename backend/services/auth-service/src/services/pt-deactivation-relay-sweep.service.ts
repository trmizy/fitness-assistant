import { logger } from "@gym-coach/shared";
import { prisma } from "../repositories/auth.repository";
import {
  attemptPtDeactivationCall,
  type PtDeactivationAction,
  type PtDeactivationAttemptResult,
  type RelayDeps,
} from "./pt-deactivation-relay.service";

/**
 * Thử lại các dòng mà `relayPtActiveStateChange` để lại ở trạng thái FAILED.
 * Cùng dạng với session-settlement-sweep.service.ts của user-service và reconciliation.service.ts của
 * payment-service: biến `running` ở mức module chặn các lượt chạy chồng nhau, và lỗi của một dòng được
 * cô lập để không dừng cả lô.
 *
 * Thử lại gửi lại ĐÚNG dòng lệnh đó (cùng seq) thay vì tạo dòng mới mỗi lần, nên dòng cũ mới là dòng được đóng;
 * dòng đã có lệnh khoá/mở mới hơn thì được đóng là SUPERSEDED, không gửi (xem pt-deactivation-relay.service.ts).
 * Lấy dòng có seq cũ nhất trước. Dòng kẹt ở PENDING (tiến trình chết giữa lúc tạo và lúc ghi kết quả) sẽ được
 * nhặt lại khi đã yên tĩnh quá PENDING_STALE_MS.
 */

// Mặc định: quét mỗi 5 phút; dòng PENDING quá 2 phút không đổi thì coi là kẹt; mỗi lượt xử lý tối đa 50 dòng.
const INTERVAL_MS = Number(process.env.PT_DEACTIVATION_SWEEP_INTERVAL_MS ?? 5 * 60 * 1000);
const PENDING_STALE_MS = Number(process.env.PT_DEACTIVATION_PENDING_STALE_MS ?? 2 * 60 * 1000);
const BATCH_SIZE = 50;

let running = false;

export function startPtDeactivationRelaySweepJob(): void {
  logger.info(`PT deactivation relay sweep started (interval: ${Math.round(INTERVAL_MS / 60000)} min)`);
  setInterval(() => {
    void runPtDeactivationRelaySweep();
  }, INTERVAL_MS);
}

export async function runPtDeactivationRelaySweep(
  deps?: RelayDeps,
): Promise<{ scanned: number; retried: number; superseded: number }> {
  if (running) {
    logger.info("[PtDeactivationSweep] Previous run still in progress — skipping tick");
    return { scanned: 0, retried: 0, superseded: 0 };
  }
  running = true;

  let scanned = 0;
  let retried = 0;
  let superseded = 0;
  try {
    const rows = await prisma.ptDeactivationCall.findMany({
      where: {
        OR: [
          { status: "FAILED" },
          { status: "PENDING", updatedAt: { lt: new Date(Date.now() - PENDING_STALE_MS) } },
        ],
      },
      orderBy: { seq: "asc" },
      take: BATCH_SIZE,
    });
    scanned = rows.length;
    if (scanned === 0) return { scanned, retried, superseded };

    logger.info(`[PtDeactivationSweep] ${scanned} relay call(s) to retry`);

    for (const row of rows) {
      try {
        const result: PtDeactivationAttemptResult = await attemptPtDeactivationCall(
          {
            id: row.id,
            ptUserId: row.ptUserId,
            action: row.action as PtDeactivationAction,
            adminId: row.adminId,
            reason: row.reason,
            seq: row.seq,
          },
          deps,
        );
        if (result === "SUPERSEDED") superseded++;
        else retried++;
      } catch (err) {
        logger.error({
          error: "PT deactivation relay retry threw unexpectedly",
          callId: row.id,
          message: (err as Error).message,
        });
      }
    }

    logger.info(`[PtDeactivationSweep] Retried ${retried}/${scanned} row(s), retired ${superseded} superseded`);
    return { scanned, retried, superseded };
  } catch (err) {
    logger.error({ error: "PT deactivation relay sweep failed", message: (err as Error).message });
    return { scanned, retried, superseded };
  } finally {
    running = false;
  }
}
