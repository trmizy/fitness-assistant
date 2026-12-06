import { logger } from "@gym-coach/shared";
import { Prisma, SessionSettlementKind } from "../generated/prisma";
import { prisma } from "../repositories/profile.repository";
import {
  CONFLICT_PREFIX,
  NEEDS_RECONCILIATION_PREFIX,
  isParkedRow,
  sessionSettlementRepository,
} from "../repositories/session-settlement.repository";
import { ledgerRefusalOf, lateOpenRefusalOf } from "./session-settlement-answers";

/**
 * Money-flow redesign plan 1.6 - "trạng thái buổi tập và trạng thái tiền phải tách nhau".
 *
 * A session's business status (NO_SHOW, CANCELLED, COMPLETED, ...) commits independently of
 * whether the money for it has actually moved. `settleTracked` is the one place that gap closes: it
 * records the attempt, runs the actual payment-service call, and on failure records FAILED instead of
 * throwing - the caller's business-status transition is never blocked or rolled back by a money-side
 * failure. `session-settlement-sweep.service.ts` retries PENDING/FAILED/stale-PROCESSING rows later,
 * using the exact same idempotency key payment-service de-duplicates on.
 *
 * Phase 0 / D58 (atomicity + apply-once):
 *  - The INTENT row is normally created by the decision itself, in the decision's own contract-locked transaction
 *    (recordSessionMoneyIntent in contract-payout.service.ts), so "decided" and "money owed" are one fact. This
 *    function then only EXECUTES it, outside any lock.
 *  - The row is CLAIMED with a compare-and-set (PENDING / FAILED / stale PROCESSING -> PROCESSING), so a sweep and
 *    a live request, or two instances, do not both start it. A live caller may take over a row a runner holds
 *    (`takeover`): payment-service is idempotent on the key, so the second call replays.
 *  - The sub-ledger bookkeeping of a result (`apply`: releasedTo*, compensatedSessions) runs in the SAME transaction
 *    that flips the row to SETTLED, behind that flip: it is applied exactly once however many times the ledger call
 *    is repeated, and a crash between "ledger answered" and "bookkeeping" simply repeats the (idempotent) call.
 *  - A row is never SETTLED without a valid payment-service confirmation (`validate`).
 */

export interface SettlementRow {
  id: string;
  status: string;
}

export interface ClaimResult {
  claimed: boolean;
  /** When not claimed: the row's status right now, and whether it is parked for a human. */
  status?: string;
  parked?: boolean;
}

export interface SettlementDeps {
  upsertPending: (input: {
    kind: SessionSettlementKind;
    idempotencyKey: string;
    sessionId: string | null;
    contractId: string;
    reason: string | null;
  }) => Promise<SettlementRow>;
  markProcessing: (id: string) => Promise<unknown>;
  markSettled: (id: string) => Promise<unknown>;
  markFailed: (id: string, error: string) => Promise<unknown>;
  /** Compare-and-set claim (Phase 0). Absent (DI unit tests): markProcessing is used. */
  claim?: (id: string, takeover: boolean) => Promise<ClaimResult>;
  /** Đặt dòng vào trạng thái chờ người xử lý (CONFLICT / NEEDS_HUMAN). Vắng (unit test DI): dùng markFailed. */
  park?: (id: string, prefix: string, message: string) => Promise<unknown>;
  /**
   * Chuyển dòng sang SETTLED và chạy `apply` trong cùng transaction, sau bước chuyển. Vắng: chỉ markSettled. `result` nếu có là câu trả lời đã xác nhận của payment-service và được lưu trên dòng
   * trong cùng transaction (chỉ với khoản đền do lỗi PT: đó là thứ view "client đã được hoàn đủ chưa?" đọc, xem session-refund-state.ts).
   */
  settleWith?: (id: string, apply: (tx: Prisma.TransactionClient) => Promise<void>, result?: unknown) => Promise<boolean>;
}

/** Một dòng kẹt PROCESSING lâu hơn mức này gần như chắc chắn là bên chạy đã sập giữa lời gọi (đọc lúc gọi). */
export function staleProcessingMs(): number {
  const raw = process.env.SESSION_SETTLEMENT_STALE_PROCESSING_MS;
  // Bên chạy hợp lệ lâu nhất giữ một dòng trong một lời gọi payment-service (<= 20 giây) cộng vài truy vấn, nên 2 phút (trước là 10) đã vượt xa "vẫn đang chạy";
  // và một lần kết thúc bị chặn (CONTRACT_ENDING) tới khi dòng đó được tất toán.
  if (raw !== undefined && raw !== "" && Number.isFinite(Number(raw)) && Number(raw) >= 0) return Number(raw);
  return 2 * 60 * 1000;
}

// ── ngưỡng số lần thử ──────────────────────────────────────────────────────────────────────────────────────────────────
// Giá trị khởi đầu, đều đọc lúc gọi từ môi trường (giá trị sai / thiếu thì dùng mặc định):
//   SETTLEMENT_WARN_ATTEMPTS  mặc định 8   cảnh báo sớm "[MoneyAttention] ... early warning" từ lần thất bại này, TRƯỚC mức trần
//   SETTLEMENT_MAX_ATTEMPTS   mặc định 12  mức trần: bước cấp buổi bị đặt NEEDS_RECONCILIATION (chờ người xử lý) kèm cảnh báo ngay "[MoneyAttention] ... needs a human"; một lần kết thúc vẫn được thử lại
//                                         (idempotent) nhưng cảnh báo ở mọi lần thử từ đây
// Cảnh báo luôn thấp hơn mức trần (và vắng khi mức trần là 1). Với tick mặc định 60 giây và back-off 60 giây -> 1 giờ (session-settlement-sweep.service.ts), lần thất bại thứ 8 tới sau lần đầu khoảng 20 phút
// và lần thứ 12 khoảng 3 giờ: người được báo khoảng 2,5 giờ trước khi bước bị đặt chờ.
function intFromEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

export const settlementMaxAttempts = (): number => intFromEnv("SETTLEMENT_MAX_ATTEMPTS", 12, 1);
export const settlementWarnAttempts = (): number => {
  const cap = settlementMaxAttempts();
  return Math.min(intFromEnv("SETTLEMENT_WARN_ATTEMPTS", 8, 1), cap - 1);
};

/** Dòng có `attempts` lần thất bại đang ở đâu: chưa gì / cảnh báo sớm / tại hoặc quá mức trần. */
export function settlementAttemptLevel(attempts: number): "OK" | "WARN" | "CAP" {
  if (attempts >= settlementMaxAttempts()) return "CAP";
  const warn = settlementWarnAttempts();
  return warn >= 1 && attempts >= warn ? "WARN" : "OK";
}

const defaultSettlementDeps: SettlementDeps = {
  upsertPending: (input) => sessionSettlementRepository.upsertPending(input),
  markProcessing: (id) => sessionSettlementRepository.markProcessing(id),
  markSettled: (id) => sessionSettlementRepository.markSettled(id),
  markFailed: (id, error) => sessionSettlementRepository.markFailed(id, error),
  claim: async (id, takeover) => {
    const row = await sessionSettlementRepository.claim(id, { staleBefore: new Date(Date.now() - staleProcessingMs()), takeover });
    if (row) return { claimed: true };
    const cur = await sessionSettlementRepository.findById(id);
    return { claimed: false, status: cur?.status, parked: !!cur && isParkedRow(cur) };
  },
  park: (id, prefix, message) => sessionSettlementRepository.park(id, prefix, message),
  settleWith: (id, apply, result) =>
    prisma.$transaction(async (tx) => {
      const flipped = await sessionSettlementRepository.settleOnce(id, tx);
      if (!flipped) return false; // somebody else settled (and applied) it first
      await apply(tx);
      if (result !== undefined && result !== null && typeof result === "object") {
        await tx.sessionSettlement.update({ where: { id }, data: { result: result as Prisma.InputJsonValue, appliedAt: new Date() } });
      }
      return true;
    }),
};

/** Các bước cấp buổi trả tiền cho client vì lỗi PT: câu trả lời của chúng mang owed / paid / unpaid. */
const PT_FAULT_KINDS: SessionSettlementKind[] = [SessionSettlementKind.PT_NO_SHOW_COMPENSATION, SessionSettlementKind.PT_LATE_ARRIVAL_COMPENSATION];

export interface SettleTrackedParams {
  kind: SessionSettlementKind;
  idempotencyKey: string;
  contractId: string;
  sessionId?: string | null;
  reason?: string | null;
}

export interface SettleTrackedOptions<R> {
  /** Câu trả lời của payment-service -> thông báo lỗi khi nó KHÔNG phải xác nhận hợp lệ (dòng giữ FAILED, không áp dụng gì). */
  validate?: (result: R) => string | null;
  /**
   * Câu trả lời MÉO MÓ (các con số tự mâu thuẫn, vd paid > owed). Khác `validate`, nó không được thử lại: phát lại cùng thao tác trả cùng câu trả lời đã lưu, và không áp dụng gì;
   * dòng bị đặt NEEDS_HUMAN kèm cảnh báo.
   */
  validateFatal?: (result: R) => string | null;
  /** Phần sổ phụ của câu trả lời; chạy trong transaction chuyển dòng sang SETTLED (áp dụng một lần). */
  apply?: (tx: Prisma.TransactionClient, result: R) => Promise<void>;
  /** Bên gọi trực tiếp được chạy dòng mà bên khác đang xử lý (mặc định true). Sweep tất toán truyền false. */
  takeover?: boolean;
}

export type SettleOutcome<R> =
  /** `applied` là false khi bên chạy khác đã chuyển dòng (và áp dụng sổ phụ) trước. */
  | { state: "SETTLED"; applied: boolean; result: R }
  | { state: "ALREADY_SETTLED" }
  /** Một bên chạy khác đang giữ dòng (chỉ sweep, hoặc bên gọi chọn không tiếp quản, mới thấy giá trị này). */
  | { state: "IN_FLIGHT" }
  /**
   * Dòng bị đặt chờ người xử lý (NEEDS_RECONCILIATION / CONFLICT / ENDED_UNSETTLED). `cause` được đặt khi CHÍNH lần gọi này đặt chờ: LEDGER_REFUSAL = payment-service từ chối
   * (409 IDEMPOTENCY_KEY_CONFLICT / 422 REQUEST_DOES_NOT_MATCH_TRANSACTION, CONFLICT), MALFORMED_ANSWER = nó trả các con số mâu thuẫn nhau (NEEDS_HUMAN). Không áp dụng gì.
   */
  | { state: "PARKED"; cause?: "LEDGER_REFUSAL" | "MALFORMED_ANSWER" }
  | { state: "FAILED"; error: string };

/**
 * Chạy `run` dưới cơ chế theo dõi thử lại. Không bao giờ ném lỗi: thất bại được ghi trên dòng (sweep và ai truy vấn `session_settlements` đều thấy) thay vì lan ra,
 * vì tới lúc phần lớn bên gọi tới điểm này thì thay đổi trạng thái nghiệp vụ của họ đã commit và không rollback được bằng cách báo lỗi ở đây.
 */
export async function settleTracked<R = void>(
  params: SettleTrackedParams,
  run: () => Promise<R>,
  deps: SettlementDeps = defaultSettlementDeps,
  opts: SettleTrackedOptions<R> = {},
): Promise<SettleOutcome<R>> {
  const row = await deps.upsertPending({
    kind: params.kind,
    idempotencyKey: params.idempotencyKey,
    sessionId: params.sessionId ?? null,
    contractId: params.contractId,
    reason: params.reason ?? null,
  });

  // Đã xong: bên gọi vào lại cùng thao tác cấp cao (một request HTTP được thử lại, hoặc sweep nhặt dòng mà bên gọi trực tiếp vừa xong) không được chạy lại.
  if (row.status === "SETTLED") return { state: "ALREADY_SETTLED" };

  if (deps.claim) {
    const claim = await deps.claim(row.id, opts.takeover ?? true);
    if (!claim.claimed) {
      if (claim.status === "SETTLED") return { state: "ALREADY_SETTLED" };
      return claim.parked ? { state: "PARKED" } : { state: "IN_FLIGHT" };
    }
  } else {
    await deps.markProcessing(row.id);
  }

  try {
    const result = await run();
    const invalid = opts.validate?.(result) ?? null;
    if (invalid) throw new Error(`UNCONFIRMED: ${invalid}`);
    const malformed = opts.validateFatal?.(result) ?? null;
    if (malformed) {
      await parkRow(deps, row.id, NEEDS_RECONCILIATION_PREFIX, `malformed payment-service answer: ${malformed}`);
      logger.error({
        error: "[MoneyAttention] payment-service answered with figures that contradict each other - parked for a human, nothing applied",
        kind: params.kind,
        idempotencyKey: params.idempotencyKey,
        contractId: params.contractId,
        sessionId: params.sessionId,
        malformed,
      });
      return { state: "PARKED", cause: "MALFORMED_ANSWER" };
    }
    let applied = true;
    if (deps.settleWith) {
      applied = await deps.settleWith(
        row.id,
        async (tx) => {
          if (opts.apply) await opts.apply(tx, result);
        },
        // Câu trả lời của khoản đền do lỗi PT được giữ cùng dòng (view trạng thái hoàn tiền đọc nó); câu trả lời của một lần giải ngân thì không.
        PT_FAULT_KINDS.includes(params.kind) ? result : undefined,
      );
    } else {
      await deps.markSettled(row.id);
    }
    return { state: "SETTLED", applied, result };
  } catch (e) {
    const refusal = ledgerRefusalOf(e);
    if (refusal) {
      // payment-service từ chối TRƯỚC khi ghi gì (khoá đã dùng cho request khác / request không khớp giao dịch thanh toán). Thử lại ra cùng lần từ chối: đặt CONFLICT cho người xử lý, không bao giờ thử lại.
      await parkRow(deps, row.id, CONFLICT_PREFIX, `payment-service refused this request (${refusal.code}): ${refusal.message}`);
      logger.error({
        error: `[MoneyAttention] payment-service refused the request (${refusal.code}) - parked CONFLICT, will not be retried`,
        kind: params.kind,
        idempotencyKey: params.idempotencyKey,
        contractId: params.contractId,
        sessionId: params.sessionId,
        message: refusal.message,
      });
      return { state: "PARKED", cause: "LEDGER_REFUSAL" };
    }
    const lateOpen = lateOpenRefusalOf(e);
    if (lateOpen) {
      // Sổ cái từ chối tự tất toán buổi (không ghi gì). Bước CHỜ một người: đặt NEEDS_HUMAN, nằm trong hàng đợi đối soát.
      await parkRow(deps, row.id, NEEDS_RECONCILIATION_PREFIX, `the session cannot be settled automatically (${lateOpen.code}): ${lateOpen.message}`);
      logger.error({
        error: `[MoneyAttention] the ledger will not settle this session on its own (${lateOpen.code}) - parked NEEDS_HUMAN, nothing moved`,
        kind: params.kind,
        idempotencyKey: params.idempotencyKey,
        contractId: params.contractId,
        sessionId: params.sessionId,
        message: lateOpen.message,
      });
      return { state: "PARKED", cause: "LEDGER_REFUSAL" };
    }
    const message = (e as Error).message;
    await deps.markFailed(row.id, message);
    logger.error({
      error: "Financial settlement failed - recorded for retry",
      kind: params.kind,
      idempotencyKey: params.idempotencyKey,
      contractId: params.contractId,
      sessionId: params.sessionId,
      message,
    });
    return { state: "FAILED", error: message };
  }
}

/** Đặt chờ qua dependency nếu có; các dep unit test DI dùng ghi nhận thất bại thay thế. */
async function parkRow(deps: SettlementDeps, id: string, prefix: string, message: string): Promise<void> {
  if (deps.park) await deps.park(id, prefix, message);
  else await deps.markFailed(id, `${prefix} ${message}`);
}
