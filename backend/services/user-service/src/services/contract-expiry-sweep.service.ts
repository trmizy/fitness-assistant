import { logger } from "@gym-coach/shared";
import { contractService } from "./contract.service";
import { trackJob } from "../lifecycle";

const INTERVAL_MS = Number(process.env.CONTRACT_EXPIRY_SWEEP_INTERVAL_MS ?? 10 * 60 * 1000);

/**
 * Định kỳ tất toán các hợp đồng đã quá endDate mà vẫn ACTIVE.
 *
 * Trước khi có job này, không nơi nào gọi contractService.expireContracts(): hợp đồng quá endDate cứ nằm ACTIVE mãi, và tiền còn trong ba
 * bucket pending của các bên cho các buổi chưa từng đặt bị kẹt vĩnh viễn (bất biến đối soát vẫn giữ vì tiền vẫn được ai đó đòi hợp lệ,
 * nhưng không ai rút được vì không gì giải phóng nó khỏi pending).
 *
 * Giống reschedule-expiry.service.ts: cùng dạng interval, cùng cơ chế chống chạy chồng. Việc cho từng hợp đồng (và cách cô lập lỗi để một hợp
 * đồng xấu không chặn cả lô) nằm trong contractService.expireContracts(); file này chỉ là timer.
 */
let running = false;
let paymentDeadlineRunning = false;
let holdbackRunning = false;

/** Sweep nhặt holdback của PT ở các hợp đồng đã kết thúc: mỗi giờ một lần là đủ. */
const HOLDBACK_SWEEP_INTERVAL_MS = Number(process.env.CONTRACT_HOLDBACK_SWEEP_INTERVAL_MS ?? 60 * 60 * 1000);

/** Hạn thanh toán (12h) chỉ cần độ chính xác cỡ vài phút — `pay` đã tự từ chối hợp đồng quá hạn
 * ngay cả khi sweep chưa chạy, nên sweep này chỉ dọn dẹp trạng thái. */
const PAYMENT_DEADLINE_INTERVAL_MS = Number(
  process.env.CONTRACT_PAYMENT_DEADLINE_SWEEP_INTERVAL_MS ?? 5 * 60 * 1000,
);

/** Starts the periodic sweeps; returns the function that stops them all (graceful shutdown). */
export function startContractExpirySweepJob(): () => void {
  logger.info(`Contract expiry sweep started (interval: ${Math.round(INTERVAL_MS / 60000)} min)`);
  const timers: NodeJS.Timeout[] = [];
  timers.push(
    setInterval(() => {
      void trackJob(runContractExpirySweep());
    }, INTERVAL_MS),
  );

  logger.info(
    `Contract payment-deadline sweep started (interval: ${Math.round(PAYMENT_DEADLINE_INTERVAL_MS / 60000)} min)`,
  );
  timers.push(
    setInterval(() => {
      void trackJob(runContractPaymentDeadlineSweep());
    }, PAYMENT_DEADLINE_INTERVAL_MS),
  );

  logger.info(`Contract holdback sweep started (interval: ${Math.round(HOLDBACK_SWEEP_INTERVAL_MS / 60000)} min)`);
  timers.push(
    setInterval(() => {
      void trackJob(runContractHoldbackSweep());
    }, HOLDBACK_SWEEP_INTERVAL_MS),
  );
  return () => timers.forEach((t) => clearInterval(t));
}

/**
 * Gọi contractService.releaseDueHoldbacks(): giải phóng phần PT holdback còn giữ lại ở các hợp đồng ĐÃ KẾT THÚC khi hợp đồng đã được đối soát
 * (quy tắc và cách cô lập lỗi từng hợp đồng nằm ở đó). Cùng dạng timer và cơ chế chống chạy chồng với các sweep ở trên. Không làm gì khi
 * không hợp đồng nào mang tỷ lệ holdback, là trường hợp hiện nay.
 */
export async function runContractHoldbackSweep(): Promise<{ released: number }> {
  if (holdbackRunning) {
    logger.info("[ContractHoldbackSweep] Previous run still in progress — skipping tick");
    return { released: 0 };
  }
  holdbackRunning = true;

  try {
    const released = await contractService.releaseDueHoldbacks();
    if (released > 0) {
      logger.info(`[ContractHoldbackSweep] Released the holdback on ${released} idle contract(s)`);
    }
    return { released };
  } catch (err) {
    logger.error({ error: "[ContractHoldbackSweep] sweep failed", message: (err as Error).message });
    return { released: 0 };
  } finally {
    holdbackRunning = false;
  }
}

/**
 * Tự huỷ hợp đồng PENDING_PAYMENT quá hạn thanh toán (paymentDueAt). Cùng khuôn với
 * runContractExpirySweep: cùng kiểu timer, cùng overlap guard; việc từng hợp đồng (và bắt lỗi
 * riêng từng cái) nằm trong contractService.cancelOverduePaymentContracts().
 */
export async function runContractPaymentDeadlineSweep(): Promise<{ cancelled: number }> {
  if (paymentDeadlineRunning) {
    logger.info("[ContractPaymentDeadlineSweep] Previous run still in progress — skipping tick");
    return { cancelled: 0 };
  }
  paymentDeadlineRunning = true;

  try {
    const cancelled = await contractService.cancelOverduePaymentContracts();
    if (cancelled > 0) {
      logger.info(`[ContractPaymentDeadlineSweep] Cancelled ${cancelled} overdue contract(s)`);
    }
    return { cancelled };
  } catch (err) {
    logger.error({
      error: "[ContractPaymentDeadlineSweep] sweep failed",
      message: (err as Error).message,
    });
    return { cancelled: 0 };
  } finally {
    paymentDeadlineRunning = false;
  }
}

export async function runContractExpirySweep(): Promise<{ expired: number }> {
  if (running) {
    logger.info("[ContractExpirySweep] Previous run still in progress — skipping tick");
    return { expired: 0 };
  }
  running = true;

  try {
    const expired = await contractService.expireContracts();
    if (expired > 0) {
      logger.info(`[ContractExpirySweep] Settled ${expired} expired contract(s)`);
    }
    return { expired };
  } catch (err) {
    logger.error({ error: "[ContractExpirySweep] sweep failed", message: (err as Error).message });
    return { expired: 0 };
  } finally {
    running = false;
  }
}
