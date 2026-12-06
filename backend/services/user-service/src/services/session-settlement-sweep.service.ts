import { logger } from "@gym-coach/shared";
import { SessionSettlementKind } from "../generated/prisma";
import {
  ENDED_UNSETTLED_PREFIX,
  NEEDS_RECONCILIATION_PREFIX,
  isParkedRow,
  sessionSettlementRepository,
} from "../repositories/session-settlement.repository";
import { contractRepository } from "../repositories/contract.repository";
import { paymentClient } from "../clients/payment.client";
import { settlingD65bEnabled } from "./session-settlement-answers";
import { withContractLock } from "./contract-lock";
import {
  assessSettlementRow,
  healHeldLateArrivalRows,
  isContractEnded,
  runSessionMoneyRow,
  settleEndedCompensationRow,
  settleContractTermination,
  SettlementInFlightError,
  type TerminationReason,
} from "./contract-payout.service";
import { settlementAttemptLevel, settlementMaxAttempts, staleProcessingMs } from "./session-settlement.service";
import { classifySettlementContract, orphanMarker, parkOrphansEnabled, withPreviousError, type SettlementContractVerdict } from "./settlement-orphan";
import { isShuttingDown, trackJob } from "../lifecycle";

/**
 * Thử lại những gì `settleTracked` (session-settlement.service.ts) để lại PENDING, FAILED hoặc kẹt PROCESSING. Giống reconciliation.service.ts của payment-service: cờ `running` ở cấp module
 * chống các tick chồng nhau, mỗi dòng lỗi được cô lập để không chặn phần còn lại của lô, polling theo interval thường, không cần hàng đợi tin nhắn cho khối lượng này.
 *
 * Thử lại gọi CHÍNH các hàm công khai mà nơi gọi gốc dùng (compensateNoShowMoney / releaseSessionMoney / settleContractTermination), không phải một bản "thô" riêng: mỗi hàm vào lại dòng bằng khoá idempotency
 * của nó, và hoặc bỏ qua (nếu thứ khác vừa tất toán) hoặc thử lại. Mỗi loại tất toán chỉ có một cách cài; sweep chỉ là một bên gọi nữa.
 *
 * Giao dịch bền:
 *  - Trước khi chạy lại một dòng cấp buổi, TIỀN ĐỀ của nó được kiểm dưới khoá hợp đồng (assessSettlementRow): dòng mà hệ thống không coi buổi là đã giao / no-show / bị gọi tắt thì không bao giờ được trả
 *    (lỗi từng khiến "PT được trả cho buổi hệ thống coi là đang chờ"). Khoá chỉ giữ cho bước kiểm đó; lời gọi payment-service được thực hiện sau, và dòng được claim bằng compare-and-set
 *    (sweep không bao giờ khởi động dòng mà bên khác đang giữ).
 *  - Các dòng được quét THEO THỨ TỰ LẦN THỬ GẦN ĐÂY NHẤT SAU CÙNG, từng trang, với back-off tăng theo số lần thử: một đống dòng không xử lý được (mồ côi của hợp đồng đã xoá, dòng quá mức trần số lần thử) không còn che mất
 *    các dòng xử lý được. Các dòng đó bị ĐẶT CHỜ kèm lý do (không bao giờ xoá, lịch sử vẫn còn) và bị loại khỏi hàng đợi; dòng đặt chờ vẫn làm một lần kết thúc bị từ chối vì tác động của chúng lên sổ cái chưa biết.
 *
 *  - Dòng ORPHAN mặc định chỉ bị BỎ QUA (giữ nguyên, không ghi); SETTLEMENT_SWEEP_PARK_ORPHANS=true (rõ ràng, chủ sản phẩm duyệt theo từng môi trường) làm sweep ĐẶT CHỜ chúng. Thế nào là orphan được quyết ở MỘT nơi,
 *    settlement-orphan.ts (dùng chung với scripts/orphan-settlement-rows.ts): hợp đồng không còn tồn tại (ENDED_UNSETTLED:CONTRACT_MISSING) hoặc chắc chắn chưa từng được trả (ENDED_UNSETTLED:NO_PAYMENT). Dòng được giữ, không bao giờ xoá,
 *    không bao giờ SETTLED, không gọi payment-service cho nó. Dòng có hợp đồng TỒN TẠI và có giao dịch thanh toán không bao giờ là orphan: dòng không định giá được là NEEDS_RECONCILIATION (hiển thị, một lần kết thúc vẫn bị từ chối).
 *  - Ngưỡng (đều cấu hình bằng env, xem session-settlement.service.ts): cảnh báo sớm "[MoneyAttention]" từ SETTLEMENT_WARN_ATTEMPTS (8), mức trần SETTLEMENT_MAX_ATTEMPTS (12) đặt bước NEEDS_RECONCILIATION kèm cảnh báo ngay.
 *  - Khi tiến trình đang tắt thì không claim dòng mới (dòng đang chạy xong trong thời gian ân hạn).
 */

const INTERVAL_MS = Number(process.env.SESSION_SETTLEMENT_SWEEP_INTERVAL_MS ?? 60 * 1000);
const BATCH_SIZE = 50;
const PAGE_SIZE = 50;
const MAX_PAGES = 20;

/** Vài lần thử đầu được thử lại ở mỗi tick; sau đó thời gian chờ nhân đôi (từ BACKOFF_BASE_MS) tới BACKOFF_MAX_MS. */
const BACKOFF_FREE_ATTEMPTS = 3;
const backoffBaseMs = () => Number(process.env.SETTLEMENT_BACKOFF_BASE_MS ?? 60_000);
const backoffMaxMs = () => Number(process.env.SETTLEMENT_BACKOFF_MAX_MS ?? 60 * 60_000);

export function settlementBackoffMs(attempts: number): number {
  if (attempts <= BACKOFF_FREE_ATTEMPTS) return 0;
  return Math.min(backoffBaseMs() * 2 ** (attempts - BACKOFF_FREE_ATTEMPTS - 1), backoffMaxMs());
}

let running = false;

export function startSessionSettlementSweepJob(): () => void {
  logger.info(`Session settlement sweep started (interval: ${Math.round(INTERVAL_MS / 1000)} s)`);
  const timer = setInterval(() => {
    void trackJob(runSettlementSweep());
  }, INTERVAL_MS);
  return () => clearInterval(timer);
}

interface SweepRow {
  id: string;
  kind: SessionSettlementKind;
  contractId: string;
  sessionId: string | null;
  reason: string | null;
  status?: string;
  attempts?: number;
  updatedAt?: Date;
  lastError?: string | null;
}

/**
 * Các dòng sweep được chạy lúc này: quét theo thứ tự lần thử gần đây nhất sau cùng, từng trang, bỏ qua dòng còn trong back-off. Việc quét có giới hạn (MAX_PAGES x PAGE_SIZE dòng), nhưng giới hạn LÔ áp dụng
 * cho các dòng thực sự ĐƯỢC THỬ, không phải số dòng được quét: một đống dòng xử lý không được ở đầu hàng đợi không được dùng hết lô.
 */
async function collectDueRows(now: number, deadlineAt?: number): Promise<SweepRow[]> {
  const stale = staleProcessingMs();
  const due: SweepRow[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    if (deadlineAt && Date.now() >= deadlineAt) break;
    const rows = (await sessionSettlementRepository.findRetryable(PAGE_SIZE, stale, page * PAGE_SIZE)) as SweepRow[];
    for (const row of rows) {
      if (isParkedRow(row)) continue;
      const waited = row.updatedAt ? now - row.updatedAt.getTime() : Number.POSITIVE_INFINITY;
      if (waited < settlementBackoffMs(row.attempts ?? 0)) continue;
      due.push(row);
    }
    if (rows.length < PAGE_SIZE) break;
  }
  return due;
}

export async function runSettlementSweep(opts: { deadlineAt?: number } = {}): Promise<{ scanned: number; retried: number }> {
  if (running) {
    logger.info("[SettlementSweep] Previous run still in progress - skipping tick");
    return { scanned: 0, retried: 0 };
  }
  running = true;

  let scanned = 0;
  let retried = 0;
  let skipped = 0;
  let parked = 0;
  try {
    // D77: khoản đền đến muộn mà một lần kết thúc trước để UNCONFIRMED không giữ gì: nó thành nghĩa vụ MỞ (hoặc kết quả đã lưu được áp dụng). Best-effort và có giới hạn: không bao giờ chặn lượt thử lại bên dưới.
    await healHeldLateArrivalRows().catch((e) => logger.warn(`[SettlementSweep] healing held late-arrival rows failed: ${(e as Error).message}`));
    const rows = await collectDueRows(Date.now(), opts.deadlineAt);
    scanned = rows.length;
    if (scanned === 0) return { scanned, retried };

    logger.info(`[SettlementSweep] ${scanned} settlement row(s) to retry`);

    let attempted = 0;
    for (const row of rows) {
      if (attempted >= BATCH_SIZE) break; // the rest waits for the next tick
      if (isShuttingDown()) {
        logger.info("[SettlementSweep] shutting down - no new row is claimed; the rest is left for the next instance");
        break;
      }
      if (opts.deadlineAt && Date.now() >= opts.deadlineAt) {
        logger.warn("[SettlementSweep] deadline reached - the rest is left for the next run");
        break;
      }
      try {
        const verdict = await dispatch(row);
        if (verdict === "RETRIED") {
          retried++;
          attempted++;
        } else if (verdict === "PARKED") parked++;
        else skipped++;
      } catch (err) {
        // Mỗi hàm bên dưới tự là best-effort (settleTracked nuốt lỗi) nên tới đây nghĩa là có gì NGOÀI thao tác được theo dõi hỏng: vẫn không được chặn phần còn lại của lô.
        logger.error({
          error: "Settlement retry threw unexpectedly",
          settlementId: row.id,
          kind: row.kind,
          message: (err as Error).message,
        });
      }
    }

    logger.info(`[SettlementSweep] Retried ${retried}/${scanned} row(s)${skipped ? `, left ${skipped}` : ""}${parked ? `, parked ${parked}` : ""}`);
    return { scanned, retried };
  } catch (err) {
    logger.error({ error: "Settlement sweep failed", message: (err as Error).message });
    return { scanned, retried };
  } finally {
    running = false;
  }
}

type Verdict = "RETRIED" | "SKIPPED" | "PARKED";

async function dispatch(row: SweepRow): Promise<Verdict> {
  if (row.kind === SessionSettlementKind.CONTRACT_TERMINATION) return dispatchTermination(row);
  return dispatchSessionRow(row);
}

/** Lần kết thúc hợp đồng đã ghi nhưng chưa xác nhận: hoàn tất với CHÍNH lý do đã ghi, không bao giờ lý do tính lại. */
async function dispatchTermination(row: SweepRow): Promise<Verdict> {
  const contract = await contractRepository.findById(row.contractId);
  const premise = classifySettlementContract(row.contractId, contract);
  if (premise.kind !== "LIVE") return handlePremise(row, premise, row.lastError);
  const reason = (row.reason ?? contract?.terminationReason ?? "COMPLETED") as TerminationReason;
  try {
    await settleContractTermination(row.contractId, reason, undefined, undefined, { takeover: false });
    return "RETRIED";
  } catch (e) {
    if (e instanceof SettlementInFlightError) return "SKIPPED"; // another runner has it
    // CONTRACT_ENDING (payment-service vẫn không tới được) đã được log và ghi trên dòng bởi chính việc kết thúc.
    if ((e as { code?: string }).code === "CONTRACT_ENDING") return "RETRIED";
    throw e;
  }
}

/** Các loại cấp buổi. Tiền đề được kiểm lại dưới khoá hợp đồng; lời gọi payment-service được thực hiện sau đó. */
async function dispatchSessionRow(row: SweepRow): Promise<Verdict> {
  const decision = await withContractLock(row.contractId, async (tx) => {
    const fresh = await sessionSettlementRepository.findById(row.id, tx);
    if (!fresh || fresh.status === "SETTLED" || isParkedRow(fresh)) return { kind: "SKIP" as const };

    const contract = await contractRepository.findById(row.contractId, tx);
    // Orphan / không định giá được / phải chờ được quyết từ dữ kiện của hợp đồng, dưới khoá, trước mọi thứ khác.
    const premise = classifySettlementContract(row.contractId, contract);
    if (premise.kind !== "LIVE") return { kind: "PREMISE" as const, verdict: await handlePremise(row, premise, fresh.lastError, tx) };

    if (contract && isContractEnded(contract)) {
      // Dòng được đọc TRƯỚC khi giành được khoá: việc kết thúc có thể đã tất toán nó trong lúc đó (nó tất toán các bước còn dở trước).
      const isCompensation =
        row.kind === SessionSettlementKind.PT_NO_SHOW_COMPENSATION || row.kind === SessionSettlementKind.PT_LATE_ARRIVAL_COMPENSATION;
      if (isCompensation && settlingD65bEnabled() && (await assessSettlementRow(row, tx)).ok) {
        // D77: hợp đồng của nó kết thúc trước khi khoản đền được tất toán (hoàn thành tự nhiên không dọn các dòng trước). Nó KHÔNG được trả (sẽ rút từ available chung của PT) và KHÔNG bị bỏ: sổ cái được hỏi và khoản đền
        // được ghi thành nghĩa vụ MỞ với client dưới khoá gốc (sau khoá; không tiền nào di chuyển).
        return { kind: "ENDED_LATE" as const };
      }
      if (isCompensation) {
        // Khoản đền còn chưa tất toán khi hợp đồng kết thúc KHÔNG được trả (việc kết thúc đã tính buổi là chưa dùng; một khoản đền tiền mặt muộn sẽ rút từ available chung của PT = tiền của hợp đồng khác).
        // Nó bị đánh dấu ENDED_UNSETTLED (loại khỏi các lần thử lại, hiển thị cho người xử lý / báo cáo đối soát).
        logger.error(`${ENDED_UNSETTLED_PREFIX} contract ${row.contractId} is ${contract.status}; ${row.kind} for session ${row.sessionId} not paid - needs a human`);
        await sessionSettlementRepository.park(row.id, ENDED_UNSETTLED_PREFIX, `contract ${row.contractId} is ${contract.status}; ${row.kind} for session ${row.sessionId} not paid - needs a human`, tx);
        return { kind: "PARKED" as const };
      }
      if (row.kind === SessionSettlementKind.SESSION_RELEASE) {
        // Phần bù của việc kết thúc cho PT mọi buổi đã đếm bất kể đã giải ngân từng cái ra sao, và một lần giải ngân gọi SAU việc kết thúc sẽ không di chuyển gì: bước bị thay thế bởi việc kết thúc đã xác nhận.
        if (!(await sessionSettlementRepository.hasUnconfirmedTermination(row.contractId, tx))) {
          await sessionSettlementRepository.settleOnce(row.id, tx);
          logger.info(`[SettlementSweep] release ${row.id} of ended contract ${row.contractId} closed: superseded by the confirmed ending`);
          return { kind: "SUPERSEDED" as const };
        }
      }
    }

    const verdict = await assessSettlementRow({ ...row, contractId: row.contractId }, tx);
    if (verdict.ok) return { kind: "RUN" as const };
    if ("wait" in verdict) return { kind: "SKIP" as const };
    // Kết luận "không bao giờ đến hạn" (buổi không giao / không bị tính ...) có thể bị VÔ HIỆU, quyết bên dưới sau khoá cùng lần tra sổ cái (bước mà sổ cái ĐÃ thực hiện không bao giờ bị vô hiệu).
    if (settlingD65bEnabled() && verdict.code === "STATE") return { kind: "VOID_CANDIDATE" as const, detail: verdict.park };
    // (orphan cấp hợp đồng đã xử lý ở trên; mọi kết luận "không bao giờ chạy được" khác được đặt chờ người xử lý, không kết thúc)
    await sessionSettlementRepository.park(row.id, NEEDS_RECONCILIATION_PREFIX, verdict.park, tx);
    logger.error(`[SettlementSweep] ${row.kind} row ${row.id} parked: ${verdict.park}`);
    return { kind: "PARKED" as const };
  });

  switch (decision.kind) {
    case "SKIP":
      return "SKIPPED";
    case "SUPERSEDED":
      return "RETRIED";
    case "PARKED":
      return "PARKED";
    case "PREMISE":
      return decision.verdict;
    case "VOID_CANDIDATE":
      return voidOrParkStateRow(row, decision.detail);
    case "ENDED_LATE": {
      const outcome = await settleEndedCompensationRow(row.id);
      return outcome === "RECORDED" || outcome === "APPLIED" ? "RETRIED" : "SKIPPED";
    }
    case "RUN":
      break;
  }

  // Lời gọi payment-service: không khoá, không transaction quanh nó; dòng được claim bằng compare-and-set bên trong.
  await runSessionMoneyRow(row, { takeover: false });

  // Mức trần số lần thử: bước cứ thất bại thì được đặt chờ người xử lý thay vì thử lại mãi.
  const after = await sessionSettlementRepository.findById(row.id);
  if (after && after.status === "FAILED" && !isParkedRow(after)) {
    const level = settlementAttemptLevel(after.attempts);
    if (level === "CAP") {
      await sessionSettlementRepository.park(
        row.id,
        NEEDS_RECONCILIATION_PREFIX,
        `${after.attempts} failed attempts (cap ${settlementMaxAttempts()}); last error: ${after.lastError ?? "none"}`,
      );
      // Cảnh báo ngay: bước cần người xử lý lúc này (findNeedingAttention liệt kê, số tiền lớn trước).
      logger.error(
        `[MoneyAttention] settlement ${row.id} (${row.kind}, contract ${row.contractId}) needs a human: parked NEEDS_RECONCILIATION after ${after.attempts} failed attempts (cap ${settlementMaxAttempts()}); last error: ${after.lastError ?? "none"}`,
      );
      return "PARKED";
    }
    if (level === "WARN") {
      logger.warn(
        `[MoneyAttention] early warning: settlement ${row.id} (${row.kind}, contract ${row.contractId}) has failed ${after.attempts} times; it will be parked for a human at ${settlementMaxAttempts()}; last error: ${after.lastError ?? "none"}`,
      );
    }
  }
  return "RETRIED";
}

/**
 * Một dòng mà tiền đề có vẻ vô hiệu. Chỉ vô hiệu nó (kết thúc, nhả khoá idempotency) khi payment-service chưa từng thực hiện bước; nếu ĐÃ thực hiện, hoặc không hỏi được, thì đặt chờ người xử lý như trước.
 */
async function voidOrParkStateRow(row: SweepRow, detail: string): Promise<Verdict> {
  let performed: boolean | null = null;
  try {
    const key = (await sessionSettlementRepository.findById(row.id))?.idempotencyKey;
    if (key) performed = (await paymentClient.lookupLedgerOperation(key)) !== null;
  } catch (e) {
    logger.warn(`[SettlementSweep] ledger lookup for ${row.id} failed (${(e as Error).message}) - parking instead of voiding`);
  }
  if (performed === false && (await sessionSettlementRepository.voidRow(row.id, detail))) {
    logger.warn(`[SettlementSweep] ${row.kind} row ${row.id} voided: ${detail} (the ledger never performed it; key released)`);
    return "PARKED";
  }
  await sessionSettlementRepository.park(row.id, NEEDS_RECONCILIATION_PREFIX, detail);
  logger.error(`[SettlementSweep] ${row.kind} row ${row.id} parked: ${detail}`);
  return "PARKED";
}

/**
 * Xử lý kết luận cấp hợp đồng của settlement-orphan.ts cho một dòng. Không bao giờ xoá, không bao giờ đánh dấu SETTLED, không bao giờ gọi payment-service:
 *   ORPHAN (hợp đồng mất / chưa từng được trả)    -> kết thúc ENDED_UNSETTLED:<CODE>, lý do và lỗi trước giữ trong last_error
 *                                                  (chỉ khi SETTLEMENT_SWEEP_PARK_ORPHANS=true; mặc định dòng chỉ bị bỏ qua, không đụng)
 *   NEEDS_RECONCILIATION (đã trả, không định giá)   -> NEEDS_RECONCILIATION kèm lý do; vẫn hiển thị và vẫn làm một lần kết thúc bị từ chối
 *   WAIT                                            -> để nguyên
 * `db` = transaction có khoá hợp đồng khi bên gọi có, để kết luận và việc đánh dấu là một sự thật.
 */
async function handlePremise(
  row: SweepRow,
  premise: Exclude<SettlementContractVerdict, { kind: "LIVE" }>,
  previousError: string | null | undefined,
  db?: Parameters<typeof sessionSettlementRepository.park>[3],
): Promise<Verdict> {
  const detailOf = (d: string) => withPreviousError(d, previousError);
  if (premise.kind === "WAIT") return "SKIPPED";
  if (premise.kind === "NEEDS_RECONCILIATION") {
    await sessionSettlementRepository.park(row.id, NEEDS_RECONCILIATION_PREFIX, detailOf(premise.detail), db);
    logger.error(`[MoneyAttention] ${row.kind} row ${row.id} parked NEEDS_RECONCILIATION: ${premise.detail}`);
    return "PARKED";
  }
  if (!parkOrphansEnabled()) return "SKIPPED";
  await sessionSettlementRepository.park(row.id, orphanMarker(premise.code), detailOf(premise.detail), db);
  logger.warn(`[SettlementSweep] ${row.kind} row ${row.id} parked as orphan (${premise.code}): ${premise.detail}`);
  return "PARKED";
}
