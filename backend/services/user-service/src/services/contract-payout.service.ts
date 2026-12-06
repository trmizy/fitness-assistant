import { logger } from "@gym-coach/shared";
import { Prisma, ContractStatus, SessionSettlementKind, SessionSettlementStatus, SessionStatus } from "../generated/prisma";
import { contractRepository } from "../repositories/contract.repository";
import { sessionRepository } from "../repositories/session.repository";
import { paymentClient, type LedgerOperationRecord } from "../clients/payment.client";
import { prisma } from "../repositories/profile.repository";
import { settleTracked, settlementAttemptLevel, staleProcessingMs, type SettleOutcome } from "./session-settlement.service";
import { callOffOpenSessions, holdUnansweredNoShowReports, sessionCallOffReasonFor } from "./contract-session-closure";
import { SYSTEM_ACTOR } from "./audit.service";
import { assertPolicyEligibility } from "./dispute-case/execution-guard";
import { lateOpenReconciliationEnabled } from "./dispute-case/flags";
import {
  withContractLock,
  codedError,
  contractEndingError,
  SESSION_SETTLEMENT_PENDING,
  CONTRACT_ENDING_CONFLICT,
} from "./contract-lock";
import {
  CONFLICT_PREFIX,
  ENDED_UNSETTLED_PREFIX,
  NEEDS_RECONCILIATION_PREFIX,
  isParkedRow,
  sessionSettlementRepository,
} from "../repositories/session-settlement.repository";
import { invalidMoneyFigures, ledgerRefusalOf, settlingD65bEnabled } from "./session-settlement-answers";
import { closeContractEpisodeOnContractEnd } from "./pt-restriction.service";
import { declaredEndingNoticeHooks, platformEndingNoticeHooks } from "./contract-termination-notices";
import { assertNotSynthetic, isSynthetic, originOf } from "./synthetic-guard.util";

/** Mọi lý do kết thúc đều đưa hợp đồng về đúng một trong hai trạng thái cuối này. */
function statusFor(reason: string): ContractStatus {
  if (reason === "COMPLETED") return ContractStatus.COMPLETED;
  if (reason === "EXPIRED") return ContractStatus.EXPIRED;
  return ContractStatus.CANCELLED; // CLIENT_CANCELLED, PT_CANCELLED, PT_BANNED, MUTUAL, PT_REPEATED_NO_SHOW, CLIENT_EXIT_DUE_TO_PT_RESTRICTION, SERVICE_DISCONTINUED_BY_PLATFORM
}

/**
 * Báo payment-service di chuyển tiền của hợp đồng khi kết quả một buổi tập được chốt.
 *
 * user-service giữ hợp đồng; payment-service giữ sổ cái. Ở đây không tính số tiền nào: chỉ chuyển bảng tỷ lệ đã đóng băng của hợp đồng sang đó
 * và ghi lại kết quả trả về, nên công thức trong hệ thống chỉ có đúng một bản cài đặt.
 *
 * ── Hình dạng mỗi bước tiền ──────────────────────────────────────────────────────────────────────────────────────
 *  1. QUYẾT ĐỊNH (transaction ngắn, dưới khoá hợp đồng): đổi trạng thái buổi (compare-and-set), bộ đếm của hợp đồng và dòng Ý ĐỊNH tất toán
 *     (`session_settlements`, khoá = khoá mà payment-service dùng để chống trùng) cùng commit hoặc cùng không. Không ghi gì qua connection khác
 *     khi quyết định đó còn có thể rollback.
 *  2. THỰC HIỆN (không khoá, không transaction): gọi payment-service, idempotent theo khoá của ý định.
 *  3. ÁP DỤNG (transaction ngắn): dòng chuyển sang SETTLED và phần sổ phụ (releasedTo*, compensatedSessions) được cộng trong CÙNG transaction,
 *     sau bước chuyển đó, nên đúng một lần dù bước 2 chạy bao nhiêu lần. Một dòng không bao giờ SETTLED dựa trên câu trả lời chưa xác nhận.
 * Sập ở bất kỳ đâu sau bước 1 vẫn để lại một ý định bền, lần gọi kế tiếp, một lần kết thúc hợp đồng (nó tất toán mọi bước còn dở trước) hoặc
 * sweep tất toán sẽ lặp lại với cùng khoá.
 */

type ContractRow = NonNullable<Awaited<ReturnType<typeof contractRepository.findById>>>;
type Tx = Prisma.TransactionClient;

function ratesOf(c: ContractRow) {
  return {
    platformRate: c.platformRate.toString(),
    ptRate: c.ptRate.toString(),
    gymRate: c.gymRate.toString(),
  };
}

/**
 * Tỷ lệ PT holdback gửi cho payment-service cho hợp đồng này, và KHÔNG gửi gì khi không có.
 *
 * Chỉ lấy snapshot của chính hợp đồng (ptHoldbackRate), và chỉ khi nó được chụp dưới một chính sách đã biết (ptHoldbackPolicyVersion > 0): dòng có tỷ lệ
 * mà không có version chính sách thì không phải hợp đồng FH-9 và không bao giờ bắt đầu giữ tiền (không hồi tố). Khi tỷ lệ là 0 thì bỏ hẳn khoá khỏi request
 * chứ không gửi "0", nên với mọi hợp đồng hiện có, body gửi đi giống hệt trước khi có holdback (contract-holdback.test.ts cố định điều này).
 *
 * Cố ý KHÔNG phụ thuộc cờ tính năng (cờ chỉ quyết định snapshot cho hợp đồng MỚI) và KHÔNG phụ thuộc holdbackReleasedAt: bản thân sổ cái biết
 * cái gì đang bị giữ cho hợp đồng, nên luật và tiền theo snapshot dù cờ sau này đổi thế nào.
 */
export function holdbackArgOf(c: ContractRow): { ptHoldbackRate?: string } {
  if (c.ptHoldbackRate == null || !((c as { ptHoldbackPolicyVersion?: number }).ptHoldbackPolicyVersion ?? 0)) return {};
  const rate = new Prisma.Decimal(c.ptHoldbackRate);
  return rate.greaterThan(0) ? { ptHoldbackRate: rate.toString() } : {};
}

function partiesOf(c: ContractRow) {
  return { ptUserId: c.ptUserId, gymId: c.gymId, clientUserId: c.clientUserId };
}

/**
 * Hợp đồng chỉ có tiền để di chuyển nếu đã thật sự được trả qua cổng thanh toán.
 *
 * Hợp đồng ký trước khi đổi sang thanh toán trực tiếp, và hợp đồng còn chờ thanh toán, không có giao dịch nào để gắn bút toán sổ cái.
 * Bỏ qua chúng là đúng chứ không phải lỗi bị che: phía sau không có số dư ký quỹ nào để giải ngân.
 */
function payableOrNull(c: ContractRow | null): ContractRow | null {
  if (!c) return null;
  if (isSynthetic(c)) return null;
  if (!c.paymentTransactionId) return null;
  if (c.price == null || c.totalSessions <= 0) return null;
  return c;
}

/** Cách một bước tất toán chạy. Bên gọi trực tiếp được tiếp quản một dòng; sweep không bao giờ khởi động dòng mà bên khác đang chạy. */
export interface SettleMode {
  takeover?: boolean;
}

// ── buổi còn dở khi hợp đồng kết thúc (với PT bị hạn chế thì thoát hợp đồng; với MỌI lý do kết thúc thì giữ tiền) ──

/**
 * Các buổi KHÔNG bị coi là đã huỷ khi hợp đồng kết thúc, với MỌI lý do: PT báo đã giao mà client chưa trả lời (PENDING_CLIENT_CONFIRMATION),
 * hoặc client đã tranh chấp (DISPUTED). Giá trị của chúng không được hoàn cũng không được giải ngân lúc kết thúc: payment-service GIỮ nó
 * (cơ chế `unresolvedSessions` sẵn có, không có khoản giữ thứ hai) và được tất toán (resolveUnresolvedSessionMoney) khi buổi được quyết định
 * qua các đường confirm / dispute / auto-confirm / phán quyết admin sẵn có, đúng một lần.
 */
export const UNRESOLVED_SESSION_STATUSES: SessionStatus[] = [
  SessionStatus.PENDING_CLIENT_CONFIRMATION,
  SessionStatus.DISPUTED,
  // Quyết định A: báo cáo "PT không tới" của client mà PT chưa trả lời. Việc kết thúc biến nó thành buổi DISPUTED (holdUnansweredNoShowReports)
  // trước khi đếm, để bản xem trước và lần kết thúc thật cho cùng kết quả.
  SessionStatus.PT_NO_SHOW_REPORTED,
];

/**
 * Số buổi của hợp đồng đang bị giữ tiền lúc này. ĐÂY là phép đếm duy nhất: lệnh kết thúc (completeContractTermination) và bản xem trước hoàn tiền
 * đều gửi đúng số này nên không lệch nhau. Buổi đã claim hạn mức (`sessionDeducted`) đang được xác nhận ngay lúc này và được tính là đã dùng, không phải bị giữ.
 */
export async function countUnresolvedSessions(contractId: string, db: Prisma.TransactionClient | typeof prisma = prisma): Promise<number> {
  return db.session.count({ where: { contractId, status: { in: UNRESOLVED_SESSION_STATUSES }, sessionDeducted: false } });
}

/**
 * Hợp đồng đã kết thúc (suy ra từ trạng thái, không có cột đánh dấu). Mọi buổi còn chờ xác nhận / bị tranh chấp của hợp đồng như vậy đã được việc
 * kết thúc tính là BỊ GIỮ (ảnh chụp của việc kết thúc lấy lúc mọi bước tiền bị chặn, xem beginContractTermination), nên quyết định về một buổi sẽ được
 * tất toán trên khoản giữ đó. Hợp đồng kết thúc TRƯỚC khi có cơ chế giữ (cũ) thì không có gì để giữ: payment-service trả 409 NO_UNRESOLVED_HELD và
 * resolveUnresolvedSessionMoney coi là "không có gì để chuyển", vì lúc kết thúc đã tất toán hết.
 */
export function isContractEnded(c: { status: ContractStatus }): boolean {
  return FINAL_CONTRACT_STATUSES.includes(c.status);
}

/**
 * Điều khoản của một lần kết thúc: lý do payment-service dùng để tính tiền và số buổi mà nó phải GIỮ thay vì hoàn. ĐÂY là nơi duy nhất để cả lần kết thúc thật
 * (completeContractTermination) và bản xem trước hoàn tiền (moneyBreakdown, qua previewClientExit) lấy điều khoản, nên bản xem trước không báo giá điều khoản mà lần thực thi sẽ không gửi.
 */
export interface TerminationTerms {
  reason: TerminationReason;
  unresolvedSessions: number;
  /**
   * Trong số `unresolvedSessions`, bao nhiêu là buổi ĐÃ GIAO (đã nằm trong `usedSessions` của hợp đồng) mà payment-service chưa từng giải ngân (các dòng UNCONFIRMED).
   * Giá trị của chúng bị giữ như mọi buổi chưa chốt, nên lệnh kết thúc (và bản xem trước) gửi `usedSessions - heldDelivered`: buổi đó được đếm một lần, là bị giữ, không đếm thêm là đã dùng.
   */
  heldDelivered?: number;
  /**
   * Id các buổi bị giữ, để sổ cái gán khoản đền khi PT đến muộn đúng vào buổi bị giữ (chỉ đếm số thì không phân biệt được buổi bị giữ với buổi đã huỷ cũng có đến muộn).
   * Chỉ có khi đúng là các buổi bị giữ (cùng số lượng với `unresolvedSessions`).
   */
  unresolvedSessionIds?: string[];
  /**
   * `contracts.compensated_sessions` nay là số HẠN MỨC (một lần PT vắng mặt đã xác nhận trừ hạn mức ngay, đã trả tiền hay chưa). payment-service tính tiền theo số lần vắng mặt
   * ĐÃ THẬT SỰ được đền; một lần vắng mặt đã đặt mà bước tiền chưa SETTLED thì bị việc kết thúc GIỮ (tính trong `unresolvedSessions`, kết quả NOT_DELIVERED), không đền thêm.
   * Đây là giá trị lệnh kết thúc và bản xem trước gửi làm `compensatedSessions`. Vắng = dùng bộ đếm của chính hợp đồng.
   */
  compensatedPaid?: number;
}

/**
 * Các buổi NO_SHOW đã trừ hạn mức ở lần đổi trạng thái cuối (có dấu) nhưng bước tiền chưa SETTLED: client được nợ giá trị của chúng mà sổ cái chưa trả.
 * Không phải nguồn sự thật thứ hai: dấu nằm trên buổi, trạng thái tiền nằm trên dòng tất toán của nó.
 */
export async function unpaidBookedNoShowIds(contractId: string, db: Prisma.TransactionClient | typeof prisma = prisma): Promise<string[]> {
  const booked = await db.session.findMany({ where: { contractId, status: SessionStatus.NO_SHOW, noShowQuotaBookedAt: { not: null } }, select: { id: true } });
  if (booked.length === 0) return [];
  const rows = await db.sessionSettlement.findMany({
    where: { idempotencyKey: { in: booked.map((s) => `PT_NO_SHOW:${s.id}`) }, status: SessionSettlementStatus.SETTLED },
    select: { idempotencyKey: true },
  });
  const paid = new Set(rows.map((r) => r.idempotencyKey));
  return booked.map((s) => s.id).filter((id) => !paid.has(`PT_NO_SHOW:${id}`));
}

/** Số lần vắng mặt payment-service phải coi là đã đền: bộ đếm hạn mức trừ đi các buổi đã đặt mà vẫn chưa trả (những buổi đó bị GIỮ). */
export async function compensatedPaidFor(contractId: string, quotaCounter: number, db: Prisma.TransactionClient | typeof prisma = prisma): Promise<number> {
  const unpaid = await unpaidBookedNoShowIds(contractId, db);
  return Math.max(0, quotaCounter - unpaid.length);
}

/**
 * Đặt hạn mức cho một lần PT vắng mặt, ĐÚNG MỘT LẦN, trong transaction đã đổi buổi sang NO_SHOW (bên gọi giữ khoá hợp đồng, hợp đồng ACTIVE).
 * Dấu theo từng buổi được đặt bằng compare-and-set; chỉ lần gọi đặt được dấu mới tăng bộ đếm. Hợp đồng đã kết thúc là nhánh lịch sử: không đặt gì.
 * Trả về việc lần gọi NÀY có đặt hay không.
 */
export async function bookNoShowQuota(tx: Tx, contractId: string, sessionId: string): Promise<boolean> {
  const contract = await contractRepository.findById(contractId, tx);
  if (!contract || isContractEnded(contract)) return false;
  if (!(await sessionRepository.claimNoShowQuota(sessionId, contractId, { requireNoShow: true }, tx))) return false;
  await contractRepository.incrementCompensatedSessions(contractId, undefined, tx);
  return true;
}

/** Các dòng buổi UNCONFIRMED (đang bị giữ) của hợp đồng đại diện cho gì. Dòng đến muộn không giữ giá trị buổi nào. */
export async function heldUnconfirmedCounts(
  contractId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<{ delivered: number; noShow: number }> {
  if (!settlingD65bEnabled()) return { delivered: 0, noShow: 0 };
  const rows = await sessionSettlementRepository.findHeldSessionRows(contractId, db);
  return {
    delivered: rows.filter((r) => r.kind === SessionSettlementKind.SESSION_RELEASE).length,
    noShow: rows.filter((r) => r.kind === SessionSettlementKind.PT_NO_SHOW_COMPENSATION).length,
  };
}

export async function terminationTermsFor(
  contractId: string,
  reason: TerminationReason,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<TerminationTerms> {
  // MỌI lý do đều giữ giá trị các buổi chờ xác nhận / bị tranh chấp (trước đây chỉ lần thoát vì PT bị hạn chế; các kiểu kết thúc khác từng chia giá trị buổi
  // bị tranh chấp cho PT / gym / nền tảng / client).
  const countedAwaiting = await countUnresolvedSessions(contractId, db);
  const held = await heldUnconfirmedCounts(contractId, db);
  // Buổi vắng mặt đã đặt mà tiền chưa SETTLED cũng bị giữ (dù dòng của nó đã bị bước dọn của việc kết thúc chuyển sang UNCONFIRMED hay chưa).
  const unpaidNoShow = await unpaidBookedNoShowIds(contractId, db);
  const heldNoShowRows = settlingD65bEnabled() ? (await sessionSettlementRepository.findHeldSessionRows(contractId, db)).filter((r) => r.kind === SessionSettlementKind.PT_NO_SHOW_COMPENSATION) : [];
  const noShowHeldIds = new Set<string>([...unpaidNoShow, ...heldNoShowRows.map((r) => r.sessionId).filter((v): v is string => !!v)]);
  const counted = countedAwaiting + held.delivered + noShowHeldIds.size;
  const c = await db.contract.findUnique({ where: { id: contractId }, select: { totalSessions: true, usedSessions: true, compensatedSessions: true } });
  const compensatedPaid = c ? Math.max(0, c.compensatedSessions - unpaidNoShow.length) : undefined; // no row (a unit test with a stubbed repository): the sender falls back to the contract's own counter
  if (counted === 0) return { reason, unresolvedSessions: 0, compensatedPaid };
  // payment-service từ chối nếu used + compensated + held > total. Không bao giờ để lỗi dữ liệu chặn một khoản hoàn tiền: chỉ giữ tối đa phần
  // hợp đồng còn có thể nợ (buổi dư nếu có thì đơn giản không bị giữ, và được log).
  // Buổi đã giao bị giữ (FH-3c) chỉ được đếm MỘT lần: là bị giữ, không đếm là đã dùng (xem TerminationTerms.heldDelivered).
  const used = c ? Math.max(0, c.usedSessions - held.delivered) : 0;
  const room = c ? Math.max(0, c.totalSessions - used - (compensatedPaid ?? 0)) : counted;
  if (counted > room) logger.warn(`[ContractPayout] ${contractId}: ${counted} sessions await a decision but only ${room} are still owed - holding ${room}`);
  const unresolvedSessions = Math.min(counted, room);
  const awaiting = await db.session.findMany({ where: { contractId, status: { in: UNRESOLVED_SESSION_STATUSES }, sessionDeducted: false }, select: { id: true } });
  const heldRows = settlingD65bEnabled() ? await sessionSettlementRepository.findHeldSessionRows(contractId, db) : [];
  const ids = [...new Set([...awaiting.map((r) => r.id), ...heldRows.map((r) => r.sessionId).filter((v): v is string => !!v), ...unpaidNoShow])];
  return {
    reason,
    unresolvedSessions,
    compensatedPaid,
    ...(held.delivered > 0 ? { heldDelivered: Math.min(held.delivered, unresolvedSessions) } : {}),
    ...(ids.length === unresolvedSessions ? { unresolvedSessionIds: ids } : {}),
  };
}

/** Phần body request cho các buổi bị giữ: vắng mặt (không phải 0) khi không có buổi nào. */
export function unresolvedArg(terms: Pick<TerminationTerms, "unresolvedSessions"> & { unresolvedSessionIds?: string[] }): { unresolvedSessions?: number; unresolvedSessionIds?: string[] } {
  return terms.unresolvedSessions > 0
    ? { unresolvedSessions: terms.unresolvedSessions, ...(terms.unresolvedSessionIds ? { unresolvedSessionIds: terms.unresolvedSessionIds } : {}) }
    : {};
}

export type UnresolvedOutcome = "DELIVERED" | "NOT_DELIVERED";

// ── tính hợp lệ của câu trả lời từ payment-service: một dòng chỉ SETTLED khi có xác nhận hợp lệ ─────────────────────

const isMoney = (v: unknown) => v !== undefined && v !== null && Number.isFinite(Number(v)) && Number(v) >= 0;

/** Câu trả lời giải ngân phải trông thế nào. Giải ngân toàn số 0 KHÔNG phải xác nhận: giá trị của buổi đã đi chỗ khác (hoặc không đi đâu). */
function invalidRelease(r: any): string | null {
  const rel = r?.released;
  if (!rel) return "payment-service did not report what it released";
  if (![rel.pt, rel.gym, rel.platform].every(isMoney)) return "payment-service reported an invalid released amount";
  if ([rel.pt, rel.gym, rel.platform].every((v) => Number(v) === 0)) {
    return "payment-service released nothing for this session (ESCROW_EMPTY) - the money is not where the contract says it is";
  }
  return null;
}

function invalidCompensation(r: any): string | null {
  if (!r || typeof r !== "object") return "payment-service did not answer with a compensation result";
  if (!isMoney(r.compensation)) return "payment-service did not report the compensation it paid";
  return null;
}

function invalidLateArrival(r: any): string | null {
  if (!r || typeof r !== "object") return "payment-service did not answer with a late-arrival result";
  return null;
}

/** Câu trả lời dứt khoát "không có gì đang bị giữ cho buổi này" của resolve-unresolved-session (không phải lỗi, không có gì để chuyển). */
type ResolveAnswer = { nothingHeld: true } | { nothingHeld?: false; moved?: { pt?: unknown; gym?: unknown; platform?: unknown } };

// ── ý định: do QUYẾT ĐỊNH ghi, trong transaction của chính nó ────────────────────────────────────────────────────────

/**
 * Trạng thái tiền của hợp đồng ngay lúc ghi một ý định, lưu trong `request_snapshot` của dòng (chỉ lúc tạo): bản ghi cố định, đọc được về việc bước đó
 * được quyết định dựa trên gì, không phụ thuộc hợp đồng sau này ra sao. Số thập phân lưu dạng chuỗi (JSON không có decimal); không bao giờ đọc lại để tính tiền, hợp đồng thật vẫn là nguồn.
 */
function contractMoneyFacts(c: ContractRow): Prisma.InputJsonObject {
  // Ghi nhận theo kiểu best-effort: không bao giờ là lý do khiến một bước tiền không ghi được, nên mọi lần đọc đều chịu được null.
  const str = (v: { toString(): string } | null | undefined) => v?.toString() ?? null;
  return {
    contractStatus: c.status ?? null,
    paymentTransactionId: c.paymentTransactionId ?? null,
    price: str(c.price),
    totalSessions: c.totalSessions ?? null,
    usedSessions: c.usedSessions ?? null,
    compensatedSessions: c.compensatedSessions ?? null,
    releasedToPt: str(c.releasedToPt),
    releasedToGym: str(c.releasedToGym),
    releasedToPlatform: str(c.releasedToPlatform),
    rates: { platformRate: str(c.platformRate), ptRate: str(c.ptRate), gymRate: str(c.gymRate) },
  };
}

/**
 * Ghi ý định tiền của một quyết định về buổi tập TRONG transaction có khoá hợp đồng `tx` của chính quyết định đó (cùng transaction mang việc compare-and-set trạng thái buổi
 * và bộ đếm hợp đồng): quyết định và nghĩa vụ cùng commit. Hợp đồng không có tiền phía sau (chưa từng được trả) thì không ghi gì. Idempotent theo khoá.
 */
async function recordIntent(
  tx: Tx,
  contractId: string,
  spec: { kind: SessionSettlementKind; idempotencyKey: string; sessionId: string; reason?: string | null; caseDecisionId?: string },
): Promise<void> {
  const contract = payableOrNull(await contractRepository.findById(contractId, tx));
  if (!contract) return;
  await sessionSettlementRepository.upsertPending(
    {
      kind: spec.kind,
      idempotencyKey: spec.idempotencyKey,
      sessionId: spec.sessionId,
      contractId,
      reason: spec.reason ?? null,
      snapshotFacts: contractMoneyFacts(contract),
      // Dispute Case: CaseDecision đã phán buổi này, lưu trong snapshot request bất biến (chỉ lúc tạo). Vắng mặt với mọi ý định khác.
      ...(spec.caseDecisionId ? { caseDecisionId: spec.caseDecisionId } : {}),
    },
    tx,
  );
}

/** Buổi đã giao: một lần giải ngân bình thường, hoặc (khi hợp đồng đã kết thúc) tất toán giá trị mà payment-service đang GIỮ. */
export function recordReleaseIntent(tx: Tx, contractId: string, sessionId: string, endedAtClaim?: boolean, caseDecisionId?: string): Promise<void> {
  return endedAtClaim
    ? recordIntent(tx, contractId, {
        kind: SessionSettlementKind.UNRESOLVED_SESSION_RESOLUTION,
        idempotencyKey: `UNRESOLVED_SESSION:${sessionId}`,
        sessionId,
        reason: "DELIVERED",
        caseDecisionId,
      })
    : recordIntent(tx, contractId, { kind: SessionSettlementKind.SESSION_RELEASE, idempotencyKey: `SESSION_RELEASE:${sessionId}`, sessionId, caseDecisionId });
}

/**
 * Helper DUY NHẤT mà mọi đường dẫn tới trạng thái cuối NO_SHOW phải đi qua, trong transaction đổi trạng thái (giữ khoá hợp đồng, hợp đồng ACTIVE):
 *   PT thừa nhận (markNoShow), PT ĐỒNG Ý với báo cáo của client (respondToNoShowReport -> markNoShow), PT huỷ buổi (cancelSession), PT chặn ngày bằng một buổi đã xác nhận
 *   (availability addException), sweep đóng phòng (PT không vào), phán quyết admin PT_NO_SHOW_CONFIRMED và Case Executor (cả hai qua resolveDisputeCore).
 * Nó (1) đặt hạn mức (compensatedSessions + 1, một lần, có dấu trên buổi) và (2) ghi ý định tiền. KHÔNG chờ thanh toán xong: hạn mức là quyền của client, tiền đi sau.
 * (Hợp đồng đã kết thúc, nhánh lịch sử, không đặt gì; phán quyết của nó ghi nhận một lần tất toán giá trị đang giữ.)
 */
export async function recordNoShowIntent(tx: Tx, contractId: string, sessionId: string, caseDecisionId?: string): Promise<void> {
  await bookNoShowQuota(tx, contractId, sessionId);
  return recordIntent(tx, contractId, { kind: SessionSettlementKind.PT_NO_SHOW_COMPENSATION, idempotencyKey: `PT_NO_SHOW:${sessionId}`, sessionId, caseDecisionId });
}

export function recordLateArrivalIntent(tx: Tx, contractId: string, sessionId: string): Promise<void> {
  return recordIntent(tx, contractId, {
    kind: SessionSettlementKind.PT_LATE_ARRIVAL_COMPENSATION,
    idempotencyKey: `PT_LATE_ARRIVAL:${sessionId}`,
    sessionId,
  });
}

/** A held session of an ended contract was decided. */
export function recordResolutionIntent(tx: Tx, contractId: string, sessionId: string, outcome: UnresolvedOutcome, caseDecisionId?: string): Promise<void> {
  return recordIntent(tx, contractId, {
    kind: SessionSettlementKind.UNRESOLVED_SESSION_RESOLUTION,
    idempotencyKey: `UNRESOLVED_SESSION:${sessionId}`,
    sessionId,
    reason: outcome,
    caseDecisionId,
  });
}

// ── thực thi bước tiền của một buổi (không khoá, không transaction quanh lời gọi HTTP) ───────────────────────────────────

/**
 * Buổi trong `UNRESOLVED_SESSION:<sessionId>` đã được quyết định: DELIVERED (client xác nhận, auto-confirm chạy, hoặc admin phán là đã giao) giải ngân giá trị cho PT/gym/nền tảng;
 * NOT_DELIVERED (admin phán là không giao / PT không đến) hoàn cho client. Thay cho giải ngân theo buổi / đền vắng mặt thông thường với buổi của hợp đồng đã kết thúc.
 *
 * Được theo dõi như mọi bước tiền theo buổi (settleTracked): thất bại được ghi lại và sweep tất toán thử lại với cùng khoá (payment-service chống trùng). Khoá đã dùng cho kết quả
 * KHÁC thì bị từ chối ồn ào: một buổi không bao giờ được giải quyết theo cả hai hướng.
 */
export async function resolveUnresolvedSessionMoney(
  contractId: string,
  sessionId: string,
  outcome: UnresolvedOutcome,
  mode: SettleMode = {},
  /** Dòng buổi UNCONFIRMED (đang bị giữ) mà lần giải quyết này tất toán: chuyển sang SETTLED trong transaction của chính lần giải quyết. */
  opts: { closeHeldRowId?: string } = {},
): Promise<SettleOutcome<ResolveAnswer> | undefined> {
  const contract = payableOrNull(await contractRepository.findById(contractId));
  if (!contract) return;

  const idempotencyKey = `UNRESOLVED_SESSION:${sessionId}`;
  const existing = await sessionSettlementRepository.findByKey(idempotencyKey);
  if (existing?.reason && existing.reason !== outcome) {
    logger.error(`[ContractPayout] session ${sessionId} was already resolved as ${existing.reason}; refusing to resolve it as ${outcome}`);
    return;
  }
  // Việc kết thúc tạo ra khoản giữ chưa được xác nhận: payment-service sẽ trả "không giữ gì" và dòng này bị đánh dấu xong vĩnh viễn.
  // Dòng ý định ở lại PENDING; sweep tất toán chạy nó khi việc kết thúc được xác nhận.
  if (!isContractEnded(contract) || (await sessionSettlementRepository.hasUnconfirmedTermination(contractId))) {
    await sessionSettlementRepository.upsertPending({
      kind: SessionSettlementKind.UNRESOLVED_SESSION_RESOLUTION,
      idempotencyKey,
      sessionId,
      contractId,
      reason: outcome,
    });
    return;
  }
  const lateGate = await lateOpenGate(sessionId);
  if (lateGate.hold) {
    await holdContestedLateStep({ kind: SessionSettlementKind.UNRESOLVED_SESSION_RESOLUTION, idempotencyKey, contractId, sessionId, reason: outcome }, lateGate.hold);
    return;
  }
  return settleTracked<ResolveAnswer>(
    { kind: SessionSettlementKind.UNRESOLVED_SESSION_RESOLUTION, idempotencyKey, contractId, sessionId, reason: outcome },
    async () => {
      try {
        return (await paymentClient.resolveUnresolvedSession({
          transactionId: contract.paymentTransactionId,
          price: contract.price!.toString(),
          totalSessions: contract.totalSessions,
          rates: ratesOf(contract),
          parties: partiesOf(contract),
          label: `Contract ${contract.id} unresolved session ${sessionId}`,
          idempotencyKey,
          outcome,
          ...holdbackArgOf(contract),
          ...(lateGate.settle ? { settleLateOpen: true } : {}),
        }, { entityOrigin: originOf(contract) })) as ResolveAnswer;
      } catch (e: any) {
        // Câu trả lời dứt khoát, không phải lỗi: sổ cái không giữ gì cho buổi này (hợp đồng kết thúc trước khi có cơ chế giữ, hoặc mọi khoản giữ đã được giải quyết).
        // Khi đó việc kết thúc đã tất toán toàn bộ giá trị, không còn gì để chuyển, và thử lại mãi cũng không giúp được ai.
        const code = e?.response?.status === 409 ? e?.response?.data?.error?.code : null;
        if (code !== "NO_UNRESOLVED_HELD" && code !== "ALL_UNRESOLVED_RESOLVED") throw e;
        logger.warn(`[ContractPayout] session ${sessionId} of ${contract.id}: ledger answered ${code} - nothing held to resolve as ${outcome}`);
        return { nothingHeld: true };
      }
    },
    undefined,
    {
      takeover: mode.takeover ?? true,
      validateFatal: (r) => (r?.nothingHeld ? null : invalidMoneyFigures(r)),
      validate: (r) => {
        if (r?.nothingHeld) return null;
        if (!r || typeof r !== "object" || !r.moved) return "payment-service did not report what it moved";
        return null;
      },
      apply: async (tx, r) => {
        if (opts.closeHeldRowId) await sessionSettlementRepository.settleOnce(opts.closeHeldRowId, tx);
        // Cùng cách ghi sổ như giải ngân thường: sổ cái thật sự đã giải ngân cho từng bên bao nhiêu.
        if (outcome === "DELIVERED" && !r?.nothingHeld) {
          const moved = (r as { moved?: { pt?: unknown; gym?: unknown; platform?: unknown } }).moved;
          await contractRepository.addReleased(
            contract.id,
            { pt: (moved?.pt ?? 0) as Prisma.Decimal.Value, gym: (moved?.gym ?? 0) as Prisma.Decimal.Value, platform: (moved?.platform ?? 0) as Prisma.Decimal.Value },
            tx,
          );
        }
      },
    },
  );
}

/**
 * LẦN GIẢI QUYẾT SAU của một buổi mà việc kết thúc đã GIỮ vì payment-service chưa từng thực hiện bước của nó (dòng UNCONFIRMED). Đi qua đường
 * `UNRESOLVED_SESSION:<sessionId>` sẵn có: DELIVERED giải ngân giá trị đang giữ cho PT / gym / nền tảng, NOT_DELIVERED hoàn cho client từ số tiền đang giữ (tiền của chính hợp đồng,
 * không đụng quỹ chung). Dòng UNCONFIRMED chuyển SETTLED trong cùng transaction của lần giải quyết, nên quyết định được áp dụng đúng một lần. Với NOT_DELIVERED, bên gọi (phán quyết admin)
 * đã đưa buổi về trạng thái không giao (CANCELLED / NO_SHOW). Không gì tự gọi hàm này: một con người quyết định, từ báo cáo đối soát.
 */
export async function resolveUnconfirmedSessionMoney(
  contractId: string,
  sessionId: string,
  outcome: UnresolvedOutcome,
): Promise<{ state: "NOT_HELD" | "WAITING" | SettleOutcome<ResolveAnswer>["state"] }> {
  const held = (await sessionSettlementRepository.findHeldSessionRows(contractId)).find(
    (r) => r.sessionId === sessionId && r.kind !== SessionSettlementKind.PT_LATE_ARRIVAL_COMPENSATION,
  );
  if (!held) return { state: "NOT_HELD" };
  const answer = await resolveUnresolvedSessionMoney(contractId, sessionId, outcome, {}, { closeHeldRowId: held.id });
  if (!answer) return { state: "WAITING" }; // the ending is not confirmed yet - the resolution row waits for it
  // A resolution somebody else already settled: close the held row too (idempotent).
  if (answer.state === "ALREADY_SETTLED" || (answer.state === "SETTLED" && !answer.applied)) await sessionSettlementRepository.settleOnce(held.id, prisma);
  return { state: answer.state };
}

/**
 * Bước tiền của một buổi vừa được DELIVERED (client xác nhận, auto-confirm chạy, hoặc admin phán như vậy). Với hợp đồng đã KẾT THÚC, giá trị buổi đang bị payment-service GIỮ
 * và được giải quyết trên khoản giữ đó; với mọi hợp đồng khác là giải ngân bình thường.
 * Việc claim hạn mức (deductQuotaOnce) gọi hàm này, không bao giờ gọi thẳng releaseSessionMoney, nên cả ba đường (confirm, auto-confirm, phán quyết admin COMPLETED) về cùng một chỗ.
 */
export async function releaseOrResolveSessionMoney(contractId: string, sessionId: string, endedAtClaim?: boolean): Promise<void> {
  // `endedAtClaim` là dữ kiện chính lần claim đã đọc dưới khoá hợp đồng (nên có thứ tự so với việc kết thúc); nếu không có (bên gọi cũ) thì đọc hợp đồng ngay lúc này.
  const ended = endedAtClaim ?? (await contractRepository.findById(contractId).then((c) => !!c && isContractEnded(c)));
  if (ended) {
    await resolveUnresolvedSessionMoney(contractId, sessionId, "DELIVERED");
    return;
  }
  await releaseSessionMoney(contractId, sessionId);
}

/**
 * Một buổi DISPUTED của hợp đồng đã kết thúc bị phán là KHÔNG giao (admin: huỷ / xác nhận PT vắng mặt): giá trị đang giữ về lại cho client. Không làm gì (false) với mọi hợp đồng khác:
 * ở đó phán quyết không từng di chuyển tiền và vẫn không. Được theo dõi và thử lại như mọi lần giải quyết.
 */
export async function resolveHeldSessionNotDelivered(contractId: string, sessionId: string): Promise<boolean> {
  const contract = await contractRepository.findById(contractId);
  if (!contract || !isContractEnded(contract)) return false;
  await resolveUnresolvedSessionMoney(contractId, sessionId, "NOT_DELIVERED");
  return true;
}

/**
 * Giá trị của một buổi đã xác nhận chuyển từ pending sang available cho cả ba bên.
 *
 * Cố ý best-effort: payment-service sập không được rollback một buổi mà client đã xác nhận, vì buổi đó thật sự đã diễn ra. Bỏ lỡ một lần giải ngân tự lành:
 * lúc kết thúc, mỗi bên được tất toán tới `tỷ lệ x (P - hoàn)` bất kể dọc đường đã giải ngân bao nhiêu, nên hậu quả duy nhất là PT chờ lâu hơn cho số tiền vẫn nhận đủ.
 * (Và từ khi có cơ chế giao dịch bền, việc kết thúc luôn tất toán mọi lần giải ngân còn dở trước, nên `alreadyReleased` gửi đi là sự thật của sổ cái.)
 */
async function applyReleaseBookkeeping(tx: Tx, contractId: string, sessionId: string, result: any): Promise<void> {
  await contractRepository.addReleased(contractId, result.released, tx);
  logger.info(
    `[ContractPayout] Released session ${sessionId} of ${contractId}: pt=${result.released.pt} gym=${result.released.gym} platform=${result.released.platform}`,
  );
}

async function applyNoShowBookkeeping(tx: Tx, contractId: string, sessionId: string, result: any): Promise<void> {
  const fresh = await tx.contract.findUnique({ where: { id: contractId }, select: { notes: true } });
  const note = `${fresh?.notes ? fresh.notes + "\n" : ""}[${new Date().toISOString().slice(0, 10)}] PT vắng buổi ${sessionId}: bồi thường ${result.compensation}đ cho khách.`;
  // Buổi đã đặt hạn mức ở lần đổi trạng thái cuối (có dấu) thì KHÔNG bị tính lại khi tiền tất toán, chỉ ghi chú. Dòng chờ từ TRƯỚC bản sửa không có dấu:
  // nó đặt hạn mức theo cách cũ, MỘT lần, rồi đặt dấu.
  if (await sessionRepository.claimNoShowQuota(sessionId, contractId, {}, tx)) await contractRepository.incrementCompensatedSessions(contractId, note, tx);
  else await tx.contract.update({ where: { id: contractId }, data: { notes: note } });
  if (Number(result.shortfall) > 0) {
    logger.warn(`[ContractPayout] No-show shortfall ${result.shortfall} on ${contractId} - the unpaid part is an open obligation to the client`);
  }
}

async function applyLateArrivalBookkeeping(_tx: Tx, contractId: string, _sessionId: string, result: any): Promise<void> {
  if (Number(result.shortfall) > 0) {
    logger.warn(`[ContractPayout] Late-arrival shortfall ${result.shortfall} on ${contractId} - the unpaid part is an open obligation to the client`);
  }
}

/**
 * Khoản đền khi đến muộn (D77) của một buổi được trả từ tiền của CHÍNH buổi đó TRƯỚC khi buổi được giải ngân. Nên buổi mà bước `PT_LATE_ARRIVAL:<id>` chưa SETTLED thì chưa được
 * giải ngân: bước D77 được thử trước (cùng thứ tự bước dọn của việc kết thúc) và nếu vẫn chưa SETTLED thì giải ngân giữ ở PENDING (ý định đã được ghi), sweep tất toán thử lại cả hai, D77 trước.
 * Giải ngân cả buổi trước sẽ trả cho PT toàn bộ V và để L bị lấy từ tiền của buổi khác. true = không có gì cản.
 */
async function lateArrivalSettledFirst(contractId: string, sessionId: string, mode: SettleMode): Promise<boolean> {
  const key = `PT_LATE_ARRIVAL:${sessionId}`;
  const row = await sessionSettlementRepository.findByKey(key);
  if (!row || row.status === SessionSettlementStatus.SETTLED) return true;
  await compensateLateArrivalMoney(contractId, sessionId, mode).catch((e) => {
    logger.warn(`[ContractPayout] D77 step of session ${sessionId} did not settle before its release: ${String(e?.message ?? e)}`);
  });
  const again = await sessionSettlementRepository.findByKey(key);
  if (again?.status === SessionSettlementStatus.SETTLED) return true;
  logger.warn(`[ContractPayout] release of session ${sessionId} waits: its D77 late-arrival step is ${again?.status ?? "missing"} (paid out of the session's own money first)`);
  return false;
}

/**
 * Cờ D77-đã-xác-minh mà sổ cái cần để trả một nghĩa vụ đến muộn đang MỞ của buổi này từ tiền của chính buổi:
 *   settle  true <=> cờ DISPUTE_CASE_LATE_OPEN_RECONCILIATION_ENABLED đang có hiệu lực VÀ dòng `PT_LATE_ARRIVAL:<id>` của buổi đã SETTLED (sổ cái thật sự ghi khoản đền / nghĩa vụ MỞ) VÀ không có
 *           dispute case MỞ nào giữ phát hiện PT_LATE là LATE_CONTESTED hay NOT_LATE cho buổi VÀ hợp đồng có review ELIGIBLE_CURRENT_POLICY đã duyệt hoặc buổi có một lần đối soát mở muộn đã duyệt. Cờ TẮT = settle false, bất kể gì khác.
 *   hold    chính D77 đang bị tranh cãi: bước tiền không được chạy (dòng bị đặt NEEDS_HUMAN, không gì di chuyển).
 * D-NEW-12 (ngoại lệ lịch sử) không có dấu dữ liệu trong code: KHÔNG được đánh giá ở đây (chủ sản phẩm quyết từng trường hợp), báo là BLOCKED.
 */
export async function lateOpenGate(sessionId: string): Promise<{ settle: boolean; hold?: string }> {
  const row = await sessionSettlementRepository.findByKey(`PT_LATE_ARRIVAL:${sessionId}`);
  if (!row) return { settle: false };
  // Review chính sách KHÔNG phải lý do để GIỮ một buổi thường. Buổi CÓ bước D77 mà hợp đồng chưa có review ELIGIBLE_CURRENT_POLICY đã duyệt thì chỉ không nhận cờ settleLateOpen:
  // bước đi vào sổ cái không có cờ, nghĩa vụ L đang MỞ bị từ chối ở đó (LATE_OPEN_FLAG_REQUIRED, không ghi gì) và L đã SETTLED được tất toán như thường.
  // Cổng chính sách chỉ nằm ở phán quyết dispute và Case Executor.
  const sess = await prisma.session.findUnique({ where: { id: sessionId }, select: { contractId: true } });
  let policyEligible = true;
  if (sess) {
    try {
      await prisma.$transaction((tx) => assertPolicyEligibility(tx, sess.contractId));
    } catch (e: any) {
      if (e?.code === "POLICY_ELIGIBILITY_UNVERIFIED" || e?.code === "POLICY_EXCEPTION_APPLIES") policyEligible = false;
      else throw e;
    }
  }
  const contested = await prisma.disputeCaseIssue.findFirst({
    where: { kind: "PT_LATE", finding: { in: ["LATE_CONTESTED", "NOT_LATE"] }, case: { sessionId, status: { notIn: ["DECISION_APPROVED", "REJECTED_INTAKE", "CLOSED"] } } },
    select: { id: true, finding: true },
  });
  if (contested) return { settle: false, hold: `the late arrival of this session is contested in an open dispute case (${contested.finding})` };
  // Cổng an toàn cuối: buổi THƯỜNG (không có Case nên không có review chính sách) chỉ được tất toán từ tiền của chính nó sau khi một lần đối soát mở muộn được admin thứ hai DUYỆT cho đúng buổi này
  // (late_open_reconciliations: một đề xuất, một lần duyệt, chưa thực thi). Cờ được đọc từ lần duyệt đã lưu, không bao giờ từ request.
  // Feature flag fail-closed (DISPUTE_CASE_LATE_OPEN_RECONCILIATION_ENABLED): khi nó KHÔNG có hiệu lực thì KHÔNG gì cấp cờ settleLateOpen cho buổi, cả lần duyệt đối soát đã lưu lẫn review ELIGIBLE_CURRENT_POLICY (policyEligible).
  // Nhánh `hold` bị tranh cãi ở trên được xét trước và giữ nguyên.
  // (payment-service tự kiểm lại cờ của nó tại điểm duy nhất tiền L MỞ di chuyển, nên gọi thẳng với settleLateOpen:true cũng bị từ chối ở đó.)
  if (!lateOpenReconciliationEnabled()) return { settle: false };
  const reconciled = policyEligible ? false : await hasApprovedLateOpenReconciliation(sessionId);
  return { settle: (policyEligible || reconciled) && row.status === SessionSettlementStatus.SETTLED };
}

/** True khi một lần đối soát mở muộn của CHÍNH buổi này đã được duyệt và chưa bị dùng (EXECUTED) hay từ chối. */
export async function hasApprovedLateOpenReconciliation(sessionId: string): Promise<boolean> {
  const n = await prisma.lateOpenReconciliation.count({ where: { sessionId, approvedAt: { not: null }, outcome: null } });
  return n > 0;
}

/**
 * Nhìn CHỈ ĐỌC nghĩa vụ đến muộn của một buổi trong sổ cái (cổng an toàn cuối): giao dịch thanh toán của hợp đồng đang giữ gì, để đường đối soát quyết định.
 * Trả null khi hợp đồng không có thanh toán phía sau.
 */
export async function readLateOpenLedgerState(contractId: string, sessionId: string) {
  const contract = payableOrNull(await contractRepository.findById(contractId));
  if (!contract) return null;
  const state = await paymentClient.readLateOpenState(
    { transactionId: contract.paymentTransactionId!, lateKey: `PT_LATE_ARRIVAL:${sessionId}`, parties: partiesOf(contract) as unknown as Record<string, unknown> },
    { entityOrigin: originOf(contract) },
  );
  return { state, price: contract.price!.toString(), totalSessions: contract.totalSessions };
}

/** Đặt dòng bước của một buổi có D77 đang bị tranh cãi vào trạng thái chờ: dòng được tạo (để hàng đợi đối soát thấy), đặt NEEDS_HUMAN, không gửi gì tới sổ cái. */
async function holdContestedLateStep(
  params: { kind: SessionSettlementKind; idempotencyKey: string; contractId: string; sessionId: string; reason?: string | null },
  why: string,
): Promise<void> {
  const row = await sessionSettlementRepository.upsertPending({ ...params, reason: params.reason ?? null });
  if (row.status === SessionSettlementStatus.SETTLED) return;
  await sessionSettlementRepository.park(row.id, NEEDS_RECONCILIATION_PREFIX, why);
  logger.error({ error: "[MoneyAttention] a session step waits: its D77 late arrival is contested - parked NEEDS_HUMAN, nothing moved", ...params, why });
}

export async function releaseSessionMoney(contractId: string, sessionId: string, mode: SettleMode = {}): Promise<void> {
  const contract = payableOrNull(await contractRepository.findById(contractId));
  if (!contract) return;
  if (!(await lateArrivalSettledFirst(contractId, sessionId, mode))) return;
  const lateGate = await lateOpenGate(sessionId);

  const idempotencyKey = `SESSION_RELEASE:${sessionId}`;
  if (lateGate.hold) {
    await holdContestedLateStep({ kind: SessionSettlementKind.SESSION_RELEASE, idempotencyKey, contractId, sessionId }, lateGate.hold);
    return;
  }
  // Có theo dõi: giải ngân thất bại được sweep tất toán thử lại, thay vì chỉ được đối soát khi hợp đồng cuối cùng kết thúc.
  await settleTracked(
    { kind: SessionSettlementKind.SESSION_RELEASE, idempotencyKey, contractId, sessionId },
    () =>
      paymentClient.releaseSession({
        transactionId: contract.paymentTransactionId,
        price: contract.price!.toString(),
        totalSessions: contract.totalSessions,
        rates: ratesOf(contract),
        parties: partiesOf(contract),
        label: `Contract ${contract.id} session ${sessionId}`,
        // Thử lại sau khi payment-service đã tất toán nhưng lời gọi này lỗi trước khi trả về (hoặc trước khi bên gọi ghi nhận thành công) không được giải ngân
        // tiền của cùng một buổi hai lần.
        idempotencyKey,
        // PT holdback nếu hợp đồng có: khoản thu nhập đầu tiên của PT bị giữ lại, nên `result.released.pt` bên dưới có thể nhỏ hơn một buổi đầy đủ (0 với buổi đầu).
        ...holdbackArgOf(contract),
        ...(lateGate.settle ? { settleLateOpen: true } : {}),
      }, { entityOrigin: originOf(contract) }),
    undefined,
    {
      takeover: mode.takeover ?? true,
      validate: invalidRelease,
      // Theo dõi số đã thật sự trả để việc kết thúc bù từng bên tới quyền lợi cuối cùng mà không trả phần đã giải ngân hai lần.
      // Được cộng trong transaction chuyển dòng sang SETTLED, nên đếm đúng một lần.
      apply: (tx, result) => applyReleaseBookkeeping(tx, contract.id, sessionId, result),
    },
  );
}

/**
 * PT không đến. Client được đền giá trị một buổi, chia cho ba bên theo tỷ lệ, và hạn mức của hợp đồng bị trừ một.
 *
 * `totalSessions` (số buổi đã mua) và `price` không đổi sau khi chốt: trước đây một lần vắng mặt giảm `totalSessions`, làm đơn giá mỗi buổi (price / totalSessions) trôi đi,
 * và hợp đồng 1 buổi không còn gì để giảm (client giữ cả tiền mặt LẪN quyền đặt buổi lần nữa). `compensatedSessions` ghi cùng sự thật đó (nợ ít hơn một hạn mức) mà không đụng
 * các số mà mọi công thức khác chia cho. Xem `getRemainingEntitlements` trong contract.service.ts để biết nơi đọc lại.
 *
 * Hàm KHÔNG ném lỗi khi thất bại (bản trước từng ném, lập luận rằng nuốt lỗi sẽ lặng lẽ thiệt cho client, nhưng trạng thái NO_SHOW của buổi đã commit và chính cổng trạng thái đó chặn mọi lần thử lại
 * qua các endpoint). `settleTracked` ghi lại thất bại và sweep tất toán thử lại: client vẫn bị thiệt một lúc nhưng không vĩnh viễn và không lặng lẽ.
 * Bộ đếm `compensatedSessions` được cộng trong cùng transaction chuyển dòng sang SETTLED, nên lỗi giữa "sổ cái đã trả" và "dòng đã được đánh dấu" không thể đếm buổi hai lần.
 */
export async function compensateNoShowMoney(contractId: string, sessionId: string, mode: SettleMode = {}): Promise<SettleOutcome<any> | undefined> {
  const contract = payableOrNull(await contractRepository.findById(contractId));
  if (!contract) return;

  const idempotencyKey = `PT_NO_SHOW:${sessionId}`;
  const lateGate = await lateOpenGate(sessionId);
  if (lateGate.hold) {
    await holdContestedLateStep({ kind: SessionSettlementKind.PT_NO_SHOW_COMPENSATION, idempotencyKey, contractId, sessionId }, lateGate.hold);
    return;
  }
  return settleTracked(
    { kind: SessionSettlementKind.PT_NO_SHOW_COMPENSATION, idempotencyKey, contractId, sessionId },
    () =>
      paymentClient.noShow({
        transactionId: contract.paymentTransactionId,
        price: contract.price!.toString(),
        totalSessions: contract.totalSessions,
        rates: ratesOf(contract),
        parties: partiesOf(contract),
        label: `Contract ${contract.id} no-show ${sessionId}`,
        idempotencyKey,
        ...(lateGate.settle ? { settleLateOpen: true } : {}),
      }, { entityOrigin: originOf(contract) }),
    undefined,
    {
      takeover: mode.takeover ?? true,
      validate: invalidCompensation,
      validateFatal: invalidMoneyFigures,
      apply: (tx, result) => applyNoShowBookkeeping(tx, contract.id, sessionId, result),
    },
  );
}

/**
 * Buổi online dạng phòng mở: PT vào phòng nhưng sau khoảng ân hạn kể từ giờ bắt đầu. Hạn mức của client không đổi (không phải vắng mặt, PT đã đến), nhưng client được đền
 * bằng tiền mặt ở một nửa mức của một lần vắng mặt đầy đủ. Gần như trùng với compensateNoShowMoney ở trên chứ không dùng helper chung, vì cùng lý do compensateLateArrival
 * của payment-service là một hàm riêng: hàm kia được các bên gọi hiện có dựa vào nguyên trạng.
 */
export async function compensateLateArrivalMoney(contractId: string, sessionId: string, mode: SettleMode = {}): Promise<SettleOutcome<any> | undefined> {
  const contract = payableOrNull(await contractRepository.findById(contractId));
  if (!contract) return;

  const idempotencyKey = `PT_LATE_ARRIVAL:${sessionId}`;
  return settleTracked(
    { kind: SessionSettlementKind.PT_LATE_ARRIVAL_COMPENSATION, idempotencyKey, contractId, sessionId },
    () =>
      paymentClient.lateArrival({
        transactionId: contract.paymentTransactionId,
        price: contract.price!.toString(),
        totalSessions: contract.totalSessions,
        rates: ratesOf(contract),
        parties: partiesOf(contract),
        label: `Contract ${contract.id} PT late arrival ${sessionId}`,
        idempotencyKey,
      }, { entityOrigin: originOf(contract) }),
    undefined,
    {
      takeover: mode.takeover ?? true,
      validate: invalidLateArrival,
      validateFatal: invalidMoneyFigures,
      apply: (tx, result) => applyLateArrivalBookkeeping(tx, contract.id, sessionId, result),
    },
  );
}

// ── một bước tiền đã ghi còn đáng chạy không? (sweep + bước dọn của việc kết thúc) ───────────────────────────────────

export type RowVerdict =
  | { ok: true }
  /** Sẽ không bao giờ chạy được: để cho người xử lý (không bao giờ xoá). `ORPHAN` = hợp đồng đã mất / không có thanh toán; `STATE` = buổi không ở trạng thái hỗ trợ bước này. */
  | { ok: false; park: string; code: "ORPHAN" | "STATE" }
  /** Not yet - leave it alone. */
  | { ok: false; wait: string };

export interface SettlementRowLike {
  id: string;
  kind: SessionSettlementKind;
  contractId: string;
  sessionId: string | null;
  reason: string | null;
}

/**
 * Trước khi chạy lại một bước tiền đã ghi, kiểm tra tiền đề của nó còn đúng (một dòng mà quyết định chưa từng commit từng bị sweep trả tiền: "PT được trả cho buổi mà hệ thống coi là đang chờ"):
 *  - hợp đồng vẫn tồn tại và có tiền phía sau;
 *  - BUỔI đang ở trạng thái hỗ trợ bước này (giải ngân cần buổi đã giao, đền vắng mặt cần buổi vắng mặt / đã huỷ, giải quyết NOT_DELIVERED cần buổi không giao ...);
 *  - việc giải quyết một buổi bị giữ phải chờ việc kết thúc tạo ra khoản giữ được xác nhận.
 * `park` = dòng này sẽ không bao giờ chạy được (để cho người xử lý, không xoá); `wait` = chưa, cứ để yên.
 */
export async function assessSettlementRow(row: SettlementRowLike, db: Tx | typeof prisma = prisma): Promise<RowVerdict> {
  const contract = await contractRepository.findById(row.contractId, db);
  if (!contract) return { ok: false, park: `contract ${row.contractId} no longer exists`, code: "ORPHAN" };
  if (!payableOrNull(contract)) return { ok: false, park: `contract ${row.contractId} has no payment behind it (nothing to move)`, code: "ORPHAN" };
  if (row.kind === SessionSettlementKind.CONTRACT_TERMINATION) return { ok: true };

  if (!row.sessionId) return { ok: false, park: `${row.kind} row has no session`, code: "STATE" };
  const session = await db.session.findUnique({
    where: { id: row.sessionId },
    select: { status: true, sessionDeducted: true, contractId: true },
  });
  if (!session) return { ok: false, park: `session ${row.sessionId} no longer exists`, code: "STATE" };
  if (session.contractId !== row.contractId) return { ok: false, park: `session ${row.sessionId} belongs to another contract`, code: "STATE" };

  const notYetDecided = session.status === SessionStatus.REQUESTED || session.status === SessionStatus.CONFIRMED;
  switch (row.kind) {
    case SessionSettlementKind.SESSION_RELEASE:
      // Chỉ nợ một lần giải ngân với buổi mà hệ thống đã đếm là đã giao / đã tính phí (sessionDeducted).
      if (!session.sessionDeducted) {
        return { ok: false, park: `session ${row.sessionId} is ${session.status} and was not delivered / charged - no release is due`, code: "STATE" };
      }
      return { ok: true };
    case SessionSettlementKind.PT_NO_SHOW_COMPENSATION:
      if (session.status !== SessionStatus.NO_SHOW && session.status !== SessionStatus.CANCELLED) {
        return { ok: false, park: `session ${row.sessionId} is ${session.status}, not a PT no-show / called-off session - no compensation is due`, code: "STATE" };
      }
      return { ok: true };
    case SessionSettlementKind.PT_LATE_ARRIVAL_COMPENSATION:
      if (notYetDecided) {
        return { ok: false, park: `session ${row.sessionId} is ${session.status}: the PT's late arrival was never decided`, code: "STATE" };
      }
      return { ok: true };
    case SessionSettlementKind.UNRESOLVED_SESSION_RESOLUTION: {
      // Việc giải quyết một buổi NO_SHOW bị giữ đi qua đường admin bốn mắt chỉ được chạy bởi chính đường đó (người duyệt tiếp tục nó); sweep tất toán / bước dọn của việc kết thúc
      // không bao giờ tự trả nó, kể cả sau một lần thử thất bại hay hết giờ, hay sau khi sập.
      if (row.sessionId && (await db.d65bResolution.findFirst({ where: { sessionId: row.sessionId, rejectedAt: null }, select: { id: true } }))) {
        return { ok: false, wait: "D65-B admin resolution: only its approver resumes this step" };
      }
      if (!isContractEnded(contract)) return { ok: false, wait: "the contract has not ended - nothing is held" };
      if (await sessionSettlementRepository.hasUnconfirmedTermination(row.contractId, db)) {
        return { ok: false, wait: "the ending that created the hold is not confirmed yet" };
      }
      if (row.reason === "DELIVERED" && !session.sessionDeducted) {
        return { ok: false, park: `session ${row.sessionId} is ${session.status} and was not delivered - a DELIVERED resolution is not due`, code: "STATE" };
      }
      if (row.reason === "NOT_DELIVERED" && session.status !== SessionStatus.CANCELLED && session.status !== SessionStatus.NO_SHOW) {
        return { ok: false, park: `session ${row.sessionId} is ${session.status} - a NOT_DELIVERED resolution is not due`, code: "STATE" };
      }
      return { ok: true };
    }
    default:
      return { ok: true };
  }
}

/** Chạy một bước tiền ở cấp buổi đã ghi, theo loại (sweep và bước dọn của việc kết thúc đều gọi). */
export async function runSessionMoneyRow(row: SettlementRowLike, mode: SettleMode = {}): Promise<void> {
  if (!row.sessionId) return;
  switch (row.kind) {
    case SessionSettlementKind.SESSION_RELEASE:
      await releaseSessionMoney(row.contractId, row.sessionId, mode);
      return;
    case SessionSettlementKind.PT_NO_SHOW_COMPENSATION:
      await compensateNoShowMoney(row.contractId, row.sessionId, mode);
      return;
    case SessionSettlementKind.PT_LATE_ARRIVAL_COMPENSATION:
      await compensateLateArrivalMoney(row.contractId, row.sessionId, mode);
      return;
    case SessionSettlementKind.UNRESOLVED_SESSION_RESOLUTION:
      if (row.reason === "DELIVERED" || row.reason === "NOT_DELIVERED") {
        await resolveUnresolvedSessionMoney(row.contractId, row.sessionId, row.reason, mode);
      }
      return;
    default:
      return;
  }
}

// ── kết thúc hợp đồng ─────────────────────────────────────────────────────────────────────────────────────────────────

export type TerminationReason =
  | "CLIENT_CANCELLED"
  | "PT_BANNED"
  | "PT_CANCELLED"
  | "MUTUAL"
  | "EXPIRED"
  | "COMPLETED"
  // Vòng 4 / Phase E2 - the client's own right to terminate after a 3rd PT no-show
  // (ptAtFault), not an admin/system decision. Same 100%-refund-of-remaining formula as
  // PT_BANNED/MUTUAL (contract-money.ts) - the PT is at fault here too, just via a pattern of
  // no-shows rather than a single administrative ban.
  | "PT_REPEATED_NO_SHOW"
  // Client rời một hợp đồng có PT bị tạm đình chỉ/cấm. Hoàn đầy đủ phần chưa dùng, không phí, và KHÔNG phải lý do do lỗi PT (payment-service không đền gì).
  // Không bao giờ do bên gọi gửi: client-exit.service.ts thay vào sau khi tự kiểm hạn chế.
  | "CLIENT_EXIT_DUE_TO_PT_RESTRICTION"
  // Chính nền tảng chấm dứt dịch vụ (vd cấm PT vĩnh viễn). Hoàn đầy đủ phần chưa dùng, không phí, KHÔNG do lỗi PT: tiền PT bị giữ lại được trả về cho PT.
  // Nó thay PT_BANNED cho mọi lần kết thúc mới (PT_BANNED chỉ còn để phát lại một lần kết thúc cũ).
  | "SERVICE_DISCONTINUED_BY_PLATFORM";

const TERMINATION_REASONS: TerminationReason[] = [
  "CLIENT_CANCELLED",
  "PT_BANNED",
  "PT_CANCELLED",
  "MUTUAL",
  "EXPIRED",
  "COMPLETED",
  "PT_REPEATED_NO_SHOW",
  "CLIENT_EXIT_DUE_TO_PT_RESTRICTION",
  "SERVICE_DISCONTINUED_BY_PLATFORM",
];

function asTerminationReason(v: string | null | undefined): TerminationReason | null {
  return v && (TERMINATION_REASONS as string[]).includes(v) ? (v as TerminationReason) : null;
}

/** States a contract never leaves. */
export const FINAL_CONTRACT_STATUSES: ContractStatus[] = [
  ContractStatus.COMPLETED,
  ContractStatus.EXPIRED,
  ContractStatus.CANCELLED,
  ContractStatus.REJECTED,
];

/** Các cột phụ tuỳ chọn ghi cùng trạng thái (đoạn "ai / vì sao" hiển thị cho client). */
export interface TerminationStatusExtra {
  cancelledBy?: string;
  cancellationReason?: string;
}

/** Việc phải commit trong CÙNG transaction với lần ghi trạng thái có điều kiện (vd các dòng thông báo). */
export interface TerminationHooks {
  inStatusWrite?: (tx: Prisma.TransactionClient, info: { contract: ContractRow; terms: TerminationTerms }) => Promise<void>;
  /** Chạy một lần sau khi transaction ghi trạng thái đã commit (push); lúc nó chạy thì việc kết thúc đã được ghi. */
  afterCommit?: (info: { contract: ContractRow; terms: TerminationTerms; result: any }) => void | Promise<void>;
}

/**
 * Hook của một lần kết thúc theo lý do đã ghi, cho các bên gọi không phải người bắt đầu: sweep hoặc lần thử lại hoàn tất một lần kết thúc mà request gốc không làm được
 * (closure của request đã mất) vẫn phải commit cùng các thông báo với lần ghi trạng thái. Module sở hữu tác dụng phụ của một lý do đăng ký một factory lúc load.
 */
const terminationHookRegistry = new Map<string, () => TerminationHooks>();
export function registerTerminationHooks(reason: TerminationReason, factory: () => TerminationHooks): void {
  terminationHookRegistry.set(reason, factory);
}
/** Các hook mà registry giữ cho `reason` (undefined nếu không có), export để test chứng minh một lý do kết thúc đã được nối. */
export function registeredTerminationHooks(reason: TerminationReason): TerminationHooks | undefined {
  return terminationHookRegistry.get(reason)?.();
}

// Các lý do mà một bên tự khai sẽ báo bên kia (và với PT_CANCELLED, xác nhận cho PT) sau khi commit.
registerTerminationHooks("PT_CANCELLED", () => declaredEndingNoticeHooks("PT_CANCELLED"));
registerTerminationHooks("CLIENT_CANCELLED", () => declaredEndingNoticeHooks("CLIENT_CANCELLED"));
registerTerminationHooks("PT_REPEATED_NO_SHOW", () => declaredEndingNoticeHooks("PT_REPEATED_NO_SHOW"));
// Các lần kết thúc do admin / nền tảng quyết định cũng báo cả hai bên (MUTUAL chỉ admin dùng; luồng gỡ khi khoá PT truyền hook riêng).
registerTerminationHooks("MUTUAL", () => platformEndingNoticeHooks("MUTUAL"));
registerTerminationHooks("EXPIRED", () => platformEndingNoticeHooks("EXPIRED"));
registerTerminationHooks("SERVICE_DISCONTINUED_BY_PLATFORM", () => platformEndingNoticeHooks("SERVICE_DISCONTINUED_BY_PLATFORM"));

export interface ContractTerminationResult {
  /** Lý do mà lần kết thúc mang: lý do ĐÃ GHI cùng nó, khác lý do được yêu cầu khi một lần kết thúc trước đó được tiếp tục. */
  reason: TerminationReason;
  /** What payment-service answered; null when the contract had no money to move. */
  result: any;
  /** True chỉ với lần gọi mà UPDATE có điều kiện thật sự đưa hợp đồng vào trạng thái cuối. */
  statusWritten: boolean;
  /**
   * Dòng hợp đồng như lúc đọc khi việc kết thúc được ghi (trạng thái của nó là trạng thái TRƯỚC lần ghi) nếu lần gọi này ghi trạng thái; DÒNG HIỆN TẠI nếu người khác đã kết thúc hợp đồng.
   */
  contract: NonNullable<Awaited<ReturnType<typeof contractRepository.findById>>>;
  /** How many sessions' value was left HELD with payment-service. */
  unresolvedSessions: number;
}

/** Một lần kết thúc tất toán tại chỗ tối đa bao nhiêu bước tiền chưa xong trước khi bỏ cuộc (mỗi bước là một lời gọi payment-service, <= 15 giây). */
export const SETTLEMENT_DRAIN_LIMIT = 3;

/** Dòng vừa ghi sắp được chính request đã quyết định nó khởi động (nó claim trong vài mili giây). */
const PENDING_GRACE_MS = () => Math.max(0, Number(process.env.SETTLEMENT_PENDING_GRACE_MS ?? 5_000));

/** Có một bên chạy đang sở hữu dòng này: PROCESSING và chưa cũ, hoặc PENDING và mới đến mức request của nó chưa kịp khởi động. */
function isLiveRow(row: { status: string; updatedAt: Date }): boolean {
  const age = Date.now() - row.updatedAt.getTime();
  if (row.status === "PROCESSING") return age < staleProcessingMs();
  if (row.status === "PENDING") return age < PENDING_GRACE_MS();
  return false;
}

const INFLIGHT_WAIT_MS = () => Math.max(0, Number(process.env.SETTLEMENT_INFLIGHT_WAIT_MS ?? 25_000));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function settlementPendingError(count: number) {
  return codedError(
    `${count} khoản tiền theo buổi tập của hợp đồng này chưa được xác nhận xong - chưa thể kết thúc hợp đồng, vui lòng thử lại sau.`,
    409,
    SESSION_SETTLEMENT_PENDING,
  );
}

/**
 * Việc kết thúc quyết định gì về các dòng buổi mà nó không tất toán được: các dòng mà nó GIỮ giá trị. Quyết định được đưa ra ngoài mọi khoá (cần tra sổ cái);
 * các dòng được chuyển sang UNCONFIRMED sau, dưới khoá hợp đồng, trong chính transaction ghi lần kết thúc.
 */
export interface SessionMoneyPlan {
  hold: Array<{ id: string; kind: SessionSettlementKind; sessionId: string | null }>;
}
const NO_PLAN: SessionMoneyPlan = { hold: [] };

/** Loại thao tác sổ cái mà payment-service xếp mỗi dòng cấp buổi vào (LedgerOperationRecord.kind). */
const LEDGER_KIND_OF: Partial<Record<SessionSettlementKind, string>> = {
  [SessionSettlementKind.SESSION_RELEASE]: "RELEASE_SESSION",
  [SessionSettlementKind.PT_NO_SHOW_COMPENSATION]: "NO_SHOW",
  [SessionSettlementKind.PT_LATE_ARRIVAL_COMPENSATION]: "LATE_ARRIVAL",
};

type UnsettledRow = Awaited<ReturnType<typeof sessionSettlementRepository.findUnsettledSessionMoney>>[number];

/**
 * payment-service ĐÃ thực hiện thao tác của dòng này (tra cứu thấy kết quả đã lưu): áp dụng kết quả đó tại chỗ, đúng một lần, trong CÙNG transaction chuyển dòng sang SETTLED
 * (releasedTo* / compensatedSessions), như thể câu trả lời gốc đã tới. Bản ghi không thuộc dòng này (giao dịch khác, loại thao tác khác) hoặc không phải xác nhận hợp lệ thì KHÔNG BAO GIỜ được áp dụng:
 * dòng bị chuyển sang CONFLICT / NEEDS_HUMAN và việc kết thúc vẫn bị từ chối.
 */
async function applyStoredLedgerResult(
  row: { id: string; kind: SessionSettlementKind; contractId: string; sessionId: string | null },
  contract: ContractRow,
  record: LedgerOperationRecord,
): Promise<"APPLIED" | "BLOCKED"> {
  const expectedKind = LEDGER_KIND_OF[row.kind];
  if ((record.transactionId && record.transactionId !== contract.paymentTransactionId) || (record.kind && expectedKind && record.kind !== expectedKind)) {
    const note = `ledger operation ${record.key} belongs to transaction ${record.transactionId ?? "?"} / kind ${record.kind ?? "?"}, not to ${contract.paymentTransactionId} / ${expectedKind}`;
    await sessionSettlementRepository.park(row.id, CONFLICT_PREFIX, note);
    logger.error({ error: "[MoneyAttention] stored ledger operation does not match the settlement row - parked CONFLICT, nothing applied", contractId: row.contractId, note });
    return "BLOCKED";
  }
  const result = record.result as any;
  let invalid: string | null;
  switch (row.kind) {
    case SessionSettlementKind.SESSION_RELEASE:
      invalid = invalidRelease(result);
      break;
    case SessionSettlementKind.PT_NO_SHOW_COMPENSATION:
      invalid = invalidCompensation(result) ?? invalidMoneyFigures(result);
      break;
    case SessionSettlementKind.PT_LATE_ARRIVAL_COMPENSATION:
      invalid = invalidLateArrival(result) ?? invalidMoneyFigures(result);
      break;
    default:
      invalid = `no stored-result bookkeeping for ${row.kind}`;
  }
  if (invalid) {
    await sessionSettlementRepository.park(row.id, NEEDS_RECONCILIATION_PREFIX, `the stored ledger result is not a valid confirmation: ${invalid}`);
    logger.error({ error: "[MoneyAttention] stored ledger result is not a valid confirmation - parked for a human, nothing applied", contractId: row.contractId, key: record.key, invalid });
    return "BLOCKED";
  }
  const sessionId = row.sessionId ?? "";
  await prisma.$transaction(async (tx) => {
    if (!(await sessionSettlementRepository.settleOnce(row.id, tx))) return; // somebody else applied it first
    if (row.kind === SessionSettlementKind.SESSION_RELEASE) await applyReleaseBookkeeping(tx, contract.id, sessionId, result);
    // Câu trả lời đã lưu CHỈ GHI NHẬN (recordedOnly: một nghĩa vụ MỞ, chưa trả gì) không đền gì: không đụng bộ đếm.
    else if (row.kind === SessionSettlementKind.PT_NO_SHOW_COMPENSATION) {
      if (result?.recordedOnly !== true) await applyNoShowBookkeeping(tx, contract.id, sessionId, result);
    }
    else await applyLateArrivalBookkeeping(tx, contract.id, sessionId, result);
    await tx.sessionSettlement.update({ where: { id: row.id }, data: { result: record.result as Prisma.InputJsonValue, appliedAt: new Date() } });
  });
  logger.info(`[ContractPayout] ${row.kind} ${row.id} of ${contract.id}: payment-service had already performed ${record.key} - stored result applied, row SETTLED`);
  return "APPLIED";
}

// ── D77: khoản đền cho client mà sổ cái chưa từng thực hiện trở thành nghĩa vụ MỞ, không phải một dòng bị mất ──────────────────────

/** Lời lưu cùng nghĩa vụ (payment-service cắt còn 120 ký tự trong báo cáo admin). */
function compensationObligationReason(kind: SessionSettlementKind, sessionId: string): string {
  return kind === SessionSettlementKind.PT_NO_SHOW_COMPENSATION
    ? `PT vắng mặt (buổi ${sessionId.slice(0, 8)}): khoản hoàn tiền chưa được thực hiện trước khi hợp đồng kết thúc; chưa chi tiền, chờ xử lý`
    : `PT vào muộn (buổi ${sessionId.slice(0, 8)}): khoản bồi thường chưa được thực hiện trước khi hợp đồng kết thúc; chưa chi tiền, chờ xử lý`;
}
const COMPENSATION_KINDS: SessionSettlementKind[] = [SessionSettlementKind.PT_NO_SHOW_COMPENSATION, SessionSettlementKind.PT_LATE_ARRIVAL_COMPENSATION];

/**
 * D77 (quyết định cuối của chủ sản phẩm): PT vào muộn, hợp đồng đang kết thúc và payment-service CHƯA TỪNG thực hiện khoản đền `PT_LATE_ARRIVAL:<sessionId>` của buổi này (tra sổ cái không thấy bản ghi).
 * Trước đây dòng bị đặt UNCONFIRMED và không giữ gì: khoản đền cho client chỉ tồn tại trong một trạng thái cục bộ. Giờ payment-service ghi nó xuống bền vững, dưới cùng khoá,
 * thành một nghĩa vụ chưa trả MỞ đối với client (loại LATE_ARRIVAL, owed = công thức đến muộn, paid = 0, có lý do), và dòng này thành trạng thái cuối (SETTLED) với câu trả lời lưu trong `result`, có obligationId.
 *
 *   - KHÔNG CÓ TIỀN DI CHUYỂN: không từ pending của hợp đồng này, không từ quỹ chung nào, không ứng trước gì. Người quyết định client vẫn phải được trả sẽ làm việc đó ngoài sổ cái
 *     và giải quyết / miễn nghĩa vụ bằng CLI FH-8 (có audit).
 *   - Idempotent từ đầu tới cuối: thao tác sổ cái có khoá (thử lại và các lần kết thúc đồng thời phát lại cùng một nghĩa vụ), lần chuyển cục bộ là cổng áp dụng một lần (settleOnce).
 *   - Nếu sổ cái hoá ra đã thực hiện khoản đền (câu trả lời không mang `recordedOnly: true`) thì kết quả thật đã lưu của nó được áp dụng đúng như applyStoredLedgerResult.
 *   - Câu trả lời không tin được thì dòng bị chuyển sang CONFLICT / NEEDS_HUMAN và việc kết thúc vẫn bị từ chối; payment-service không tới được thì dòng giữ nguyên và việc kết thúc cũng vẫn bị từ chối:
 *     nghĩa vụ phải bền TRƯỚC khi việc kết thúc được ghi.
 */
async function recordUnperformedCompensation(
  row: { id: string; kind: SessionSettlementKind; contractId: string; sessionId: string | null; idempotencyKey: string },
  contract: ContractRow,
): Promise<"RECORDED" | "APPLIED" | "BLOCKED"> {
  const sessionId = row.sessionId ?? "";
  const isNoShow = row.kind === SessionSettlementKind.PT_NO_SHOW_COMPENSATION;
  const what = isNoShow ? "no-show" : "late-arrival";
  let answer: any;
  try {
    answer = await (isNoShow ? paymentClient.recordNoShowObligation : paymentClient.recordLateArrivalObligation).call(paymentClient, {
      transactionId: contract.paymentTransactionId,
      price: contract.price!.toString(),
      totalSessions: contract.totalSessions,
      rates: ratesOf(contract),
      parties: partiesOf(contract),
      label: `Contract ${contract.id} ${isNoShow ? "no-show" : "PT late arrival"} ${sessionId}`,
      idempotencyKey: row.idempotencyKey,
      reason: compensationObligationReason(row.kind, sessionId),
    }, { entityOrigin: originOf(contract) });
  } catch (e) {
    const refusal = ledgerRefusalOf(e);
    if (refusal) {
      await sessionSettlementRepository.park(row.id, CONFLICT_PREFIX, `payment-service refused to record the ${what} obligation (${refusal.code}): ${refusal.message}`);
      logger.error({ error: `[MoneyAttention] payment-service refused the ${what} obligation (${refusal.code}) - parked CONFLICT`, contractId: row.contractId, sessionId });
    } else {
      logger.warn(`[ContractPayout] ${row.contractId}: recording the ${what} obligation of ${sessionId} failed (${(e as Error).message}) - the ending stays refused, will be retried`);
    }
    return "BLOCKED";
  }
  const recordedOnly = answer?.recordedOnly === true;
  const invalid =
    (isNoShow ? invalidCompensation(answer) : invalidLateArrival(answer)) ??
    invalidMoneyFigures(answer) ??
    (recordedOnly && Number(answer.owed) > 0 && typeof answer.obligationId !== "string" ? "payment-service recorded no obligation for a compensation that is owed" : null) ??
    (recordedOnly && Number(answer.paid) !== 0 ? "payment-service reported a record-only answer that paid money" : null);
  if (invalid) {
    await sessionSettlementRepository.park(row.id, NEEDS_RECONCILIATION_PREFIX, `the ${what} obligation answer is not valid: ${invalid}`);
    logger.error({ error: `[MoneyAttention] ${what} obligation answer is not valid - parked for a human, nothing applied`, contractId: row.contractId, sessionId, invalid });
    return "BLOCKED";
  }
  await prisma.$transaction(async (tx) => {
    if (!(await sessionSettlementRepository.settleOnce(row.id, tx))) return; // a concurrent ending already closed it
    // A record-only answer compensated nothing, so the NO_SHOW counter (compensatedSessions) is NOT touched; a real one is applied as always.
    if (isNoShow) {
      if (!recordedOnly) await applyNoShowBookkeeping(tx, contract.id, sessionId, answer);
    } else await applyLateArrivalBookkeeping(tx, contract.id, sessionId, answer);
    await tx.sessionSettlement.update({ where: { id: row.id }, data: { result: answer as Prisma.InputJsonValue, appliedAt: new Date() } });
  });
  logger.info(
    recordedOnly
      ? `[ContractPayout] ${contract.id}: ${what} compensation of ${sessionId} was never performed - recorded as OPEN obligation ${answer.obligationId ?? "(owed 0)"} (owed ${answer.owed}, paid 0); row ${row.id} SETTLED, no money moved`
      : `[ContractPayout] ${contract.id}: ${what} compensation of ${sessionId} had been performed after all - stored result applied, row ${row.id} SETTLED`,
  );
  return recordedOnly ? "RECORDED" : "APPLIED";
}

/** A row an earlier build parked because its contract had ended before it settled ("ENDED_UNSETTLED: contract X is COMPLETED ..."): not an orphan marker. */
const isEndedUnsettledCompensation = (row: { status: string; lastError?: string | null }) =>
  row.status === "FAILED" && !!row.lastError && row.lastError.startsWith(`${ENDED_UNSETTLED_PREFIX} contract `);

/**
 * One client-compensation settlement row (PT no-show / PT late arrival) that is not SETTLED and whose contract has ENDED (or whose row an
 * earlier build left UNCONFIRMED / parked ENDED_UNSETTLED): ask the ledger, read-only; performed -> apply its stored result, not
 * performed -> record the OBLIGATION (owner rule: an obligation is never lost after the contract ends). Used by the settlement sweep
 * (natural completion never drains rows first). No money moves. SKIPPED = nothing to do (already settled, a live runner has it, the
 * premise is not met, no payment behind the contract).
 */
export async function settleEndedCompensationRow(rowId: string): Promise<"RECORDED" | "APPLIED" | "BLOCKED" | "SKIPPED"> {
  const row = await sessionSettlementRepository.findById(rowId);
  if (!row || !COMPENSATION_KINDS.includes(row.kind) || row.status === "SETTLED" || !row.sessionId) return "SKIPPED";
  if (row.status !== "UNCONFIRMED" && !isEndedUnsettledCompensation(row) && (isParkedRow(row) || isLiveRow(row))) return "SKIPPED";
  const contract = payableOrNull(await contractRepository.findById(row.contractId));
  if (!contract) return "SKIPPED";
  if (!(await assessSettlementRow(row)).ok) return "SKIPPED";
  let record: LedgerOperationRecord | null;
  try {
    record = await paymentClient.lookupLedgerOperation(row.idempotencyKey);
  } catch (e) {
    logger.warn(`[ContractPayout] ledger lookup for compensation row ${row.id} failed (${(e as Error).message}) - left as it is`);
    return "BLOCKED";
  }
  if (record) return (await applyStoredLedgerResult(row, contract, record)) === "APPLIED" ? "APPLIED" : "BLOCKED";
  if (row.kind === SessionSettlementKind.PT_NO_SHOW_COMPENSATION) {
    const sess = await prisma.session.findUnique({ where: { id: row.sessionId }, select: { noShowQuotaBookedAt: true } });
    if (sess?.noShowQuotaBookedAt) {
      // Quota A+: this no-show was booked at the terminal change while the contract was ACTIVE and its money step was still unpaid when the contract ended, so the ending HELD its value
      // (unresolvedSessionIds, NOT_DELIVERED). Recording an OPEN obligation as well would be a second claim on the same money; the held value is resolved to the client by the existing
      // resolution (same key UNRESOLVED_SESSION:<id>), which also closes this row. If the ledger refuses (e.g. an OPEN late-arrival obligation without a verified flag) the row stays held (UNCONFIRMED)
      // and the resolution is parked NEEDS_HUMAN: the late-open reconciliation path takes it from there.
      await sessionSettlementRepository.holdUnconfirmed(row.id, "the ending holds this booked no-show's value; resolved to the client against the held value", prisma);
      await resolveUnresolvedSessionMoney(row.contractId, row.sessionId, "NOT_DELIVERED", { takeover: false }, { closeHeldRowId: row.id }).catch((e) =>
        logger.warn(`[ContractPayout] resolving the held no-show ${row.sessionId} failed (${(e as Error).message}) - left held`),
      );
      return (await sessionSettlementRepository.findById(row.id))?.status === SessionSettlementStatus.SETTLED ? "APPLIED" : "BLOCKED";
    }
  }
  return recordUnperformedCompensation(row, contract);
}

/**
 * Chữa các dòng đền bù mà bản build TRƯỚC để lại: dòng đến muộn bị đặt UNCONFIRMED (không giữ gì) và dòng đền bù bị đặt ENDED_UNSETTLED ("chưa trả, cần người xử lý").
 * Mỗi dòng thành một nghĩa vụ MỞ hoặc được áp dụng kết quả đã lưu. Giới hạn số dòng mỗi tick.
 */
export async function healHeldLateArrivalRows(limit = 20): Promise<{ recorded: number; applied: number; blocked: number }> {
  const out = { recorded: 0, applied: 0, blocked: 0 };
  if (!settlingD65bEnabled()) return out;
  const rows = [
    ...(await sessionSettlementRepository.findHeldLateArrivalRows(limit)),
    ...(await sessionSettlementRepository.findEndedUnsettledCompensations(limit)),
  ];
  for (const row of rows) {
    const verdict = await settleEndedCompensationRow(row.id);
    if (verdict === "RECORDED") out.recorded++;
    else if (verdict === "APPLIED") out.applied++;
    else if (verdict === "BLOCKED") out.blocked++;
  }
  return out;
}

/**
 * Xử lý các dòng buổi mà một lần kết thúc không chạy được cũng không chờ được (FAILED sau khi thử lại, bị đặt NEEDS_HUMAN): hỏi payment-service (chỉ đọc)
 * xem nó đã từng thực hiện thao tác dưới khoá của dòng chưa.
 *   - ĐÃ THỰC HIỆN  -> kết quả đã lưu được áp dụng tại đây ({@link applyStoredLedgerResult}); dòng SETTLED và việc kết thúc đi tiếp.
 *   - CHƯA THỰC HIỆN -> buổi được coi như mọi buổi chưa chốt (D45-L3 / D52): phần chắc chắn chưa dùng được hoàn ngay và giá trị buổi bị GIỮ trong pending của chính hợp đồng
 *                      (dòng thành UNCONFIRMED trong transaction của việc kết thúc). Dòng của buổi chưa từng giao / bị tính phí thì tiền đề vô hiệu: kết thúc và nhả khoá.
 *                      Dòng ĐẾN MUỘN không giữ giá trị buổi: payment-service ghi nó thành nghĩa vụ MỞ với client (D77, recordUnperformedCompensation) và dòng kết thúc ngay.
 *   - không biết   -> (payment-service không tới được, bản ghi mâu thuẫn, bản ghi không phải xác nhận hợp lệ, một bên chạy đang xử lý) dòng vẫn là vật cản: bên gọi từ chối việc kết thúc như trước.
 * Một bước mà sổ cái ĐÃ thực hiện nhưng hệ thống không còn coi là đến hạn thì không bao giờ bị vô hiệu: đó là quyết định của con người.
 */
async function reconcileUnverifiedSessionMoney(contractId: string, left: UnsettledRow[]): Promise<{ plan: SessionMoneyPlan; blocked: number }> {
  const contract = payableOrNull(await contractRepository.findById(contractId));
  if (!contract) return { plan: NO_PLAN, blocked: left.length };

  const candidates = left.filter((r) => r.status !== "CONFLICT" && !isLiveRow(r)).slice(0, 100);
  let blocked = left.length - candidates.length;
  const found = new Map<string, LedgerOperationRecord>();
  let lookupOk = candidates.length === 0;
  if (candidates.length > 0) {
    try {
      const answer = await paymentClient.lookupLedgerOperations(candidates.map((r) => r.idempotencyKey));
      for (const op of answer.operations) found.set(op.key, op);
      lookupOk = true;
    } catch (e) {
      logger.warn(`[ContractPayout] ${contractId}: ledger lookup failed (${(e as Error).message}) - the unverified session step(s) keep the ending refused`);
    }
  }
  if (!lookupOk) return { plan: NO_PLAN, blocked: left.length };

  const plan: SessionMoneyPlan = { hold: [] };
  for (const row of candidates) {
    const record = found.get(row.idempotencyKey);
    const verdict = await assessSettlementRow(row);
    const premiseVoid = !verdict.ok && "park" in verdict && verdict.code === "STATE";
    if (record) {
      if (!verdict.ok) {
        blocked++; // the ledger moved money for a step the system does not consider due: a human decides
        continue;
      }
      if ((await applyStoredLedgerResult(row, contract, record)) === "BLOCKED") blocked++;
      continue;
    }
    if (verdict.ok) {
      if (row.kind === SessionSettlementKind.PT_LATE_ARRIVAL_COMPENSATION) {
        // D77: không giữ (không có giá trị buổi để giữ), được ghi thành nghĩa vụ MỞ trước khi việc kết thúc được ghi.
        if ((await recordUnperformedCompensation(row, contract)) === "BLOCKED") blocked++;
        continue;
      }
      plan.hold.push({ id: row.id, kind: row.kind, sessionId: row.sessionId });
    } else if (premiseVoid && (await sessionSettlementRepository.voidRow(row.id, (verdict as { park: string }).park))) {
      logger.warn(`[ContractPayout] ${row.kind} row ${row.id} of ${contractId}: premise void (${(verdict as { park: string }).park}) and the ledger never performed it - closed, key released`);
    } else {
      blocked++;
    }
  }
  return { plan, blocked };
}

/**
 * Tất toán mọi bước tiền cấp buổi còn dở (giải ngân, đền vắng mặt / đến muộn) của một hợp đồng ĐANG CHẠY TRƯỚC khi việc kết thúc được ghi, NGOÀI mọi khoá.
 * Ảnh chụp {usedSessions, compensatedSessions, alreadyReleased} và công thức hoàn tiền của việc kết thúc giả định mọi buổi đã đếm đều đã thật sự được trả; một buổi chưa tất toán
 * sẽ bị việc kết thúc tính lại và trả lần thứ hai. Idempotent: mỗi dòng chạy lại với khoá riêng (payment-service chống trùng) và sổ phụ của nó được áp dụng một lần.
 * Dòng mà một request sống đang xử lý thì được CHỜ (không lặp) tối đa SETTLEMENT_INFLIGHT_WAIT_MS.
 *
 * Bước vẫn không tất toán được (khi SETTLING_D65B bật): hỏi sổ cái (chỉ đọc) xem nó đã thực hiện bước chưa ({@link reconcileUnverifiedSessionMoney}); đã thực hiện thì áp dụng;
 * chưa thì việc kết thúc GIỮ (trả trong plan, chuyển trạng thái trong transaction của việc kết thúc). Chỉ bước mà trạng thái không xác lập được (payment-service không tới được,
 * bản ghi mâu thuẫn, một bên chạy đang xử lý) mới làm việc kết thúc bị từ chối (409 SESSION_SETTLEMENT_PENDING), ồn ào, bên gọi thử lại. Với SETTLING_D65B=false mọi bước chưa tất toán đều từ chối việc kết thúc như trước.
 */
export async function settleUnsettledSessionMoneyFirst(contractId: string): Promise<SessionMoneyPlan> {
  // Hợp đồng đã kết thúc chỉ đang được chữa / phát lại: không bao giờ trả khoản đền thêm lên trên một lần kết thúc đã tất toán.
  const current = await contractRepository.findById(contractId);
  if (!current || isContractEnded(current)) return NO_PLAN;
  const d65b = settlingD65bEnabled();

  for (let round = 0; round < 2; round++) {
    const rows = await sessionSettlementRepository.findUnsettledSessionMoney(contractId, prisma, { excludeHeld: d65b });
    if (rows.length === 0) return NO_PLAN;
    for (const row of rows.slice(0, SETTLEMENT_DRAIN_LIMIT)) {
      if (isParkedRow(row)) continue; // needs a human (or, with D65-B, the ledger lookup below); it would keep the ending refused
      let cur = row;
      if (isLiveRow(cur)) {
        // Một bên chạy khác đang xử lý dòng này (hoặc request vừa ghi nó sắp khởi động) nên chờ nó thay vì lặp lại lời gọi payment-service của nó.
        const until = Date.now() + INFLIGHT_WAIT_MS();
        while (Date.now() < until) {
          await sleep(100);
          const again = await sessionSettlementRepository.findById(cur.id);
          if (!again) break;
          cur = again;
          if (!isLiveRow(cur)) break;
        }
        if (cur.status === "SETTLED") continue;
      }
      const verdict = await assessSettlementRow(cur);
      if (!verdict.ok) {
        // Kết luận "không bao giờ đến hạn" được quyết cùng với lần tra sổ cái bên dưới (chỉ vô hiệu khi sổ cái chưa từng làm).
        if ("park" in verdict && !(d65b && verdict.code === "STATE")) {
          await sessionSettlementRepository.park(cur.id, NEEDS_RECONCILIATION_PREFIX, verdict.park);
        }
        continue;
      }
      await runSessionMoneyRow(cur);
    }
  }
  const left = await sessionSettlementRepository.findUnsettledSessionMoney(contractId, prisma, { excludeHeld: d65b });
  if (left.length === 0) return NO_PLAN;
  if (!d65b) throw settlementPendingError(left.length);

  const { plan, blocked } = await reconcileUnverifiedSessionMoney(contractId, left);
  if (blocked > 0) throw settlementPendingError(blocked);
  const after = await sessionSettlementRepository.findUnsettledSessionMoney(contractId, prisma, { excludeHeld: true });
  const planned = new Set(plan.hold.map((h) => h.id));
  const unplanned = after.filter((r) => !planned.has(r.id));
  if (unplanned.length > 0) throw settlementPendingError(unplanned.length);
  return plan;
}

/** An ending that is recorded and being carried through. */
export interface TerminationIntent {
  contractId: string;
  /** The reason RECORDED with the ending (D59: a retry never recomputes it). */
  reason: TerminationReason;
  /** Điều bên gọi này đã yêu cầu (khác `reason` khi nó tiếp tục một lần kết thúc mà người khác đã ghi). */
  requestedReason: TerminationReason;
  extra?: TerminationStatusExtra;
  /** The CONTRACT_TERMINATION row; null for a contract with no money behind it. */
  rowId: string | null;
  /** An earlier recorded ending was found and reused. */
  resumed: boolean;
  /** The contract as read when the ending was recorded. */
  contract: ContractRow;
}

const MAX_BEGIN_ROUNDS = 4;

/** Một khoản giữ đã lên kế hoạch không chuyển trạng thái được (một bên chạy giành mất dòng): transaction bị rollback và việc kết thúc thử lại. */
class HoldRaceError extends Error {}

/**
 * BƯỚC 1 của một lần kết thúc: GHI NHẬN nó. Dưới khoá hợp đồng, trong vài mili giây và không gọi mạng: không được còn gì chưa xong (xem settleUnsettledSessionMoneyFirst),
 * rồi lần kết thúc đã được chấp nhận (lý do, đoạn "ai/vì sao") được ghi bền thành dòng ý định CONTRACT_TERMINATION của hợp đồng. Từ lúc commit này, hợp đồng ở trạng thái ĐANG KẾT THÚC:
 * mọi hành động đổi tiền trên nó trả 409 CONTRACT_ENDING nên bộ đếm và số đã giải ngân bị đóng băng, và mọi lần thử lại, sweep hay bên gọi khác tiếp tục CHÍNH lần kết thúc này
 * (cùng lý do, cùng khoá `CONTRACT_TERMINATE:<id>`), không tính lại gì. Trả null nếu hợp đồng không tồn tại.
 *
 * Các dòng buổi mà bước dọn quyết định GIỮ (`plan`) là những dòng chưa xong duy nhất được phép; chúng được chuyển sang UNCONFIRMED trong chính transaction này (compare-and-set, nên một bên chạy
 * giành mất dòng thì cả lần thử bắt đầu lại), nhờ đó "có dòng UNCONFIRMED" kéo theo "đã có lần kết thúc được ghi". Chỉ lần kết thúc MỚI mới giữ dòng; lần tiếp tục thì vẫn từ chối.
 *
 * `drain: false` = bên gọi (client-exit, đang giữ khoá PT) đã tất toán các bước còn dở ngoài khoá của nó và truyền `plan` kết quả; thấy bước dở nào khác thì từ chối việc kết thúc
 * (409 SESSION_SETTLEMENT_PENDING) thay vì chờ mạng dưới khoá đó.
 */
export async function beginContractTermination(
  contractId: string,
  reason: TerminationReason,
  extra?: TerminationStatusExtra,
  opts: { drain?: boolean; plan?: SessionMoneyPlan } = {},
): Promise<TerminationIntent | null> {
  const drain = opts.drain ?? true;
  const d65b = settlingD65bEnabled();
  let plan = opts.plan ?? NO_PLAN;
  for (let round = 1; round <= MAX_BEGIN_ROUNDS; round++) {
    if (drain) plan = await settleUnsettledSessionMoneyFirst(contractId);

    let outcome;
    try {
      outcome = await withContractLock(contractId, async (tx) => {
        const raw = await contractRepository.findById(contractId, tx);
        if (!raw) return { kind: "NOT_FOUND" as const };
        assertNotSynthetic(raw);
        const ended = isContractEnded(raw);
        let holds: UnsettledRow[] = [];
        if (!ended) {
          const outstanding = await sessionSettlementRepository.findUnsettledSessionMoney(contractId, tx, { excludeHeld: d65b });
          if (outstanding.length > 0) {
            const planned = new Set(plan.hold.map((h) => h.id));
            const resumedEnding = d65b ? await sessionSettlementRepository.findTerminationRow(contractId, tx) : null;
            if (!d65b || resumedEnding || outstanding.some((r) => !planned.has(r.id))) return { kind: "OUTSTANDING" as const, count: outstanding.length };
            holds = outstanding;
          }
        }

        const payable = payableOrNull(raw);
        if (!payable) return { kind: "UNPAID" as const, raw };

        const existing = await sessionSettlementRepository.findTerminationRow(contractId, tx);
        if (existing) {
          const recorded = asTerminationReason(existing.reason) ?? (ended ? asTerminationReason(raw.terminationReason) : null) ?? reason;
          return { kind: "INTENT" as const, raw, rowId: existing.id, reason: recorded, resumed: existing.status !== "SETTLED" };
        }

        // Lần kết thúc mới. Đoạn "ai/vì sao" hiển thị cho client được ghi cùng (lần ghi trạng thái cuối lặp lại nó), để một sweep hoàn tất việc kết thúc sau này vẫn báo ai đã kết thúc và vì sao.
        const recorded = ended ? (asTerminationReason(raw.terminationReason) ?? reason) : reason;
        if (!ended && extra && (extra.cancelledBy !== undefined || extra.cancellationReason !== undefined)) {
          await tx.contract.updateMany({
            where: { id: raw.id, status: raw.status },
            data: {
              ...(extra.cancelledBy !== undefined ? { cancelledBy: extra.cancelledBy } : {}),
              ...(extra.cancellationReason !== undefined ? { cancellationReason: extra.cancellationReason } : {}),
            },
          });
        }
        const row = await sessionSettlementRepository.upsertPending(
          {
            kind: SessionSettlementKind.CONTRACT_TERMINATION,
            idempotencyKey: `CONTRACT_TERMINATE:${contractId}`,
            sessionId: null,
            contractId,
            reason: recorded,
            snapshotFacts: contractMoneyFacts(raw),
          },
          tx,
        );
        // Các dòng bị giữ, trong CÙNG transaction với ý định. Nếu có dòng nào bị một bên chạy giành mất trong lúc đó thì không giữ gì cả.
        for (const h of holds) {
          const held = await sessionSettlementRepository.holdUnconfirmed(
            h.id,
            `payment-service never performed ${h.idempotencyKey}; the ending HOLDS this session's value (SETTLING_D65B) - an admin decides it (resolve as DELIVERED / NOT_DELIVERED)`,
            tx,
          );
          if (!held) throw new HoldRaceError();
        }
        return { kind: "INTENT" as const, raw, rowId: row.id, reason: recorded, resumed: false };
      });
    } catch (e) {
      if (e instanceof HoldRaceError) {
        if (!drain || round === MAX_BEGIN_ROUNDS) throw settlementPendingError(plan.hold.length);
        continue; // a runner took a row we meant to hold: settle / decide again
      }
      throw e;
    }

    if (outcome.kind === "NOT_FOUND") return null;
    if (outcome.kind === "OUTSTANDING") {
      if (!drain || round === MAX_BEGIN_ROUNDS) throw settlementPendingError(outcome.count);
      continue; // a money step was decided between the drain and the lock: settle it, then try again
    }
    const effectiveReason = outcome.kind === "UNPAID" ? reason : outcome.reason;
    return {
      contractId,
      reason: effectiveReason,
      requestedReason: reason,
      extra,
      rowId: outcome.kind === "INTENT" ? outcome.rowId : null,
      resumed: outcome.kind === "INTENT" ? outcome.resumed : false,
      contract: outcome.raw,
    };
  }
  throw settlementPendingError(0);
}

/**
 * Bảo đảm hợp đồng đã được ghi trạng thái (hoàn thành tự nhiên) có dòng CONTRACT_TERMINATION được ghi là FAILED, để sweep tất toán tìm thấy bước tiền kể cả khi lần thử chết trước khi
 * kịp ghi dòng của chính nó (vd việc kết thúc bị từ chối vì một lần giải ngân trước vẫn còn dở). Không bao giờ đụng vào dòng đã SETTLED hoặc đã bị đặt chờ người xử lý.
 */
export async function recordTerminationAttemptFailed(contractId: string, reason: TerminationReason, message: string): Promise<void> {
  const row = await sessionSettlementRepository.upsertPending({
    kind: SessionSettlementKind.CONTRACT_TERMINATION,
    idempotencyKey: `CONTRACT_TERMINATE:${contractId}`,
    sessionId: null,
    contractId,
    reason,
  });
  if (row.status !== "SETTLED" && !isParkedRow(row)) await sessionSettlementRepository.markFailed(row.id, message);
}

/**
 * HOÀN THÀNH TỰ NHIÊN, nguyên tử: hợp đồng chuyển ACTIVE -> COMPLETED và ý định CONTRACT_TERMINATION của nó (lý do COMPLETED, khoá `CONTRACT_TERMINATE:<id>`, cùng dòng mà
 * beginContractTermination ghi cho mọi kiểu kết thúc khác) được ghi trong MỘT transaction. Trước đây trạng thái ghi trước, ý định ghi sau (contract.service.ts), nên sập giữa hai việc để lại
 * hợp đồng COMPLETED không có ý định: sweep tất toán không bao giờ thấy và PT / gym không bao giờ được trả từ tiền pending của hợp đồng.
 *
 * Việc đổi trạng thái vẫn là UPDATE có điều kiện như trước (chỉ hợp đồng ACTIVE; null = giữa chừng nó đã kết thúc bằng cách khác và lần kết thúc đó sở hữu hợp đồng và tiền của nó).
 * Hợp đồng không có tiền phía sau (chưa trả / chưa có giá) thì không ghi ý định, như mọi kiểu kết thúc khác. COMPLETED KHÔNG có nghĩa tiền đã di chuyển: điều đó là dòng chuyển SETTLED,
 * trong transaction áp dụng câu trả lời đã xác nhận của payment-service (completeContractTermination); xem findEndedPaidWithoutSettledTermination.
 *
 * Cố ý không lấy khoá hợp đồng: UPDATE có điều kiện chính là compare-and-set, upsert ý định idempotent theo khoá duy nhất, và bên gọi (checkAndCompleteContract) có thể chạy cạnh code đang
 * giữ khoá PT (thứ tự khoá: PT trước, hợp đồng sau).
 */
export async function completeContractRecordingEnding(contractId: string, extra: { completedAt: Date }): Promise<ContractRow | null> {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.contract.updateMany({
      where: { id: contractId, status: ContractStatus.ACTIVE },
      data: { status: ContractStatus.COMPLETED, ...extra },
    });
    if (count === 0) return null;
    const contract = await contractRepository.findById(contractId, tx);
    if (!contract) return null;
    if (payableOrNull(contract)) {
      await sessionSettlementRepository.upsertPending(
        {
          kind: SessionSettlementKind.CONTRACT_TERMINATION,
          idempotencyKey: `CONTRACT_TERMINATE:${contractId}`,
          sessionId: null,
          contractId,
          reason: "COMPLETED",
          snapshotFacts: contractMoneyFacts(contract),
        },
        tx,
      );
    }
    return contract;
  });
}

/** The settlement sweep found the ending's row held by another runner. Not an error. */
export class SettlementInFlightError extends Error {
  constructor(public readonly rowId: string) {
    super(`settlement ${rowId} is being processed by another runner`);
  }
}

class StatusWriteRetry extends Error {}

/** Số lần một lần kết thúc thất bại thì có người được báo (việc kết thúc vẫn được thử lại, có back-off, bất kể). */
/** @deprecated đã được thay bằng SETTLEMENT_MAX_ATTEMPTS (mặc định 12) qua settlementAttemptLevel(); giữ lại để các import hiện có còn biên dịch được. */
export const TERMINATION_ATTENTION_ATTEMPTS = Number(process.env.TERMINATION_ATTENTION_ATTEMPTS ?? 12);

/**
 * BƯỚC 2-3 của một lần kết thúc: THỰC HIỆN NÓ, ngoài mọi khoá và mọi transaction:
 *   a. huỷ các buổi chưa bắt đầu và giữ các báo cáo "PT không tới" chưa được trả lời (idempotent, theo trạng thái);
 *   b. lệnh terminate gửi payment-service với lý do ĐÃ GHI và các bộ đếm đã đóng băng, idempotent theo `CONTRACT_TERMINATE:<id>`. Câu trả lời được đối chiếu với điều đã ghi:
 *      lý do khác hoặc số buổi giữ khác là CONFLICT, để cho người xử lý, không bao giờ ghi đè;
 *   c. trong MỘT transaction ngắn: dòng chuyển SETTLED và trạng thái cuối của hợp đồng được ghi (có điều kiện theo trạng thái đã đọc) cùng mọi thứ bên gọi cần commit kèm (thông báo).
 * payment-service lỗi thì việc kết thúc vẫn được ghi và ở trạng thái chưa xác nhận: hàm ném 409 CONTRACT_ENDING (không bao giờ báo "đã kết thúc"), dòng là FAILED kèm lỗi, và lần thử lại
 * của bên gọi hay sweep lặp lại nó. Sau TERMINATION_ATTENTION_ATTEMPTS lần thất bại, dòng được báo ồn ào cho người xử lý (vẫn tiếp tục được thử lại với back-off).
 */
export async function completeContractTermination(
  intent: TerminationIntent,
  callerHooks?: TerminationHooks,
  mode: SettleMode = {},
): Promise<ContractTerminationResult> {
  const { contractId } = intent;
  const hooks = callerHooks ?? terminationHookRegistry.get(intent.reason)?.();
  // Đoạn "ai/vì sao" ghi cùng việc kết thúc (lần kết thúc được tiếp tục từ dòng thì không có `extra` trong bộ nhớ).
  const extra: TerminationStatusExtra | undefined =
    intent.extra ??
    (intent.contract.cancelledBy || intent.contract.cancellationReason
      ? {
          ...(intent.contract.cancelledBy ? { cancelledBy: intent.contract.cancelledBy } : {}),
          ...(intent.contract.cancellationReason ? { cancellationReason: intent.contract.cancellationReason } : {}),
        }
      : undefined);

  // a. Các buổi, theo trạng thái. Làm trước các bước tiền và trạng thái có chủ đích: nếu phía dưới có gì lỗi thì hợp đồng vẫn mở (ENDING) và lần thử lại tìm thấy nó;
  // và lặp lại ở mỗi lần gọi (phát lại sẽ chữa phần còn sót). Idempotent và có CAS theo từng buổi nên an toàn cạnh mọi hành động đồng thời trên buổi.
  await callOffOpenSessions(contractId, sessionCallOffReasonFor(intent.reason, extra?.cancellationReason), {
    actorUserId: extra?.cancelledBy ?? SYSTEM_ACTOR,
    auditExtra: { terminationReason: intent.reason },
  });
  // Báo cáo "PT không tới" của client chưa được trả lời bị GIỮ cùng các buổi bị tranh chấp (thành một buổi DISPUTED loại PT_NO_SHOW_CLAIM trong hàng đợi admin),
  // không bị huỷ và hoàn theo mức của việc kết thúc.
  await holdUnansweredNoShowReports(contractId, { actorUserId: extra?.cancelledBy ?? SYSTEM_ACTOR, terminationReason: intent.reason });

  const fresh = await contractRepository.findById(contractId);
  if (!fresh) throw new Error(`Contract ${contractId} no longer exists`);
  assertNotSynthetic(fresh);
  let contract = payableOrNull(fresh);
  // Bộ đếm bị đóng băng khi việc kết thúc được ghi (mọi bước tiền bị từ chối), nên điều khoản giống nhau ở mọi lần thử, trừ ngay sau một lần từ chối TERMINATE_SNAPSHOT_STALE
  // (một bước đã qua điểm đóng băng commit ở sổ cái): khi đó cả hai được đọc lại (xem vòng lặp bên dưới).
  let terms: TerminationTerms = contract ? await terminationTermsFor(contract.id, intent.reason) : { reason: intent.reason, unresolvedSessions: 0 };

  // b. The money.
  let result: any = null;
  if (contract && intent.rowId) {
    // Một lần PHÁT LẠI (việc kết thúc đã được xác nhận: hợp đồng đã ở trạng thái cuối, hoặc dòng đã SETTLED) chỉ báo câu trả lời đã lưu. Câu trả lời đó mang số đếm của ngày việc kết thúc chạy
    // (các buổi bị giữ thường đã được quyết định từ đó) nên không so với số của hôm nay. Chỉ việc kết thúc còn đang được xác nhận mới bị đối chiếu với điều đã ghi.
    const replay = isContractEnded(fresh) || (await sessionSettlementRepository.findById(intent.rowId))?.status === "SETTLED";
    const claimed = await sessionSettlementRepository.claim(intent.rowId, {
      staleBefore: new Date(Date.now() - staleProcessingMs()),
      takeover: mode.takeover ?? true,
    });
    if (!claimed) {
      const cur = await sessionSettlementRepository.findById(intent.rowId);
      if (cur && isParkedRow(cur)) {
        throw codedError(`Việc kết thúc hợp đồng cần được kiểm tra thủ công: ${cur.lastError}`, 409, CONTRACT_ENDING_CONFLICT);
      }
      // Một bên chạy khác đang giữ: sweep để yên; bên gọi trực tiếp được phép tiếp quản (không tới đây).
      if (cur && cur.status !== "SETTLED" && (mode.takeover ?? true) === false) throw new SettlementInFlightError(intent.rowId);
      // Đã SETTLED: lời gọi bên dưới chỉ phát lại câu trả lời đã lưu (idempotent) để báo nó.
    }
    for (let attempt = 1; ; attempt++) {
    try {
      result = await paymentClient.terminate({
        transactionId: contract.paymentTransactionId,
        price: contract.price!.toString(),
        totalSessions: contract.totalSessions,
        // Buổi đã giao mà sổ cái chưa từng giải ngân thì bị GIỮ (tính trong unresolvedSessions), không tính thêm là đã dùng.
        usedSessions: Math.max(0, contract.usedSessions - (terms.heldDelivered ?? 0)),
        // Nếu không có phần này, remainingValue() của payment-service không biết một buổi vắng mặt đã được đền bằng tiền mặt và tính nó là hạn mức chưa dùng, cộng thêm vào
        // khoản tiền mặt client đã nhận: trả giá trị cùng một buổi hai lần.
        // Số lần vắng mặt mà sổ cái THẬT SỰ đã đền (bộ đếm hạn mức trừ các buổi đã đặt mà chưa trả, vốn bị giữ trong unresolvedSessions).
        compensatedSessions: terms.compensatedPaid ?? contract.compensatedSessions,
        rates: ratesOf(contract),
        reason: terms.reason,
        alreadyReleased: {
          pt: contract.releasedToPt.toString(),
          gym: contract.releasedToGym.toString(),
          platform: contract.releasedToPlatform.toString(),
        },
        parties: partiesOf(contract),
        label: `Contract ${contract.id} termination`,
        // Một hợp đồng chỉ kết thúc một lần, bất kể lý do nào kích hoạt: khoá này ổn định qua các lần thử lại của CÙNG lần kết thúc.
        idempotencyKey: `CONTRACT_TERMINATE:${contract.id}`,
        // PT holdback: trả về cho PT khi kết thúc bình thường, một phần trả cho client làm khoản đền khi kết thúc do lỗi PT; payment-service quyết định từ sổ cái của nó.
        ...holdbackArgOf(contract),
        ...unresolvedArg(terms),
      }, { entityOrigin: originOf(contract) });
      break;
    } catch (e) {
      const refusal = ledgerRefusalOf(e);
      // Sổ cái thấy NHIỀU giải ngân / vắng mặt hơn số liệu lần gọi này mang (một bước đã qua điểm đóng băng của user-service commit trong lúc đó). Nó không ghi gì.
      // Thử lại có giới hạn: chờ các bước đang chạy, ĐỌC LẠI bộ đếm và các buổi bị giữ, gọi lại. Không bao giờ dùng ảnh chụp cũ, không bao giờ vòng vô hạn;
      // sau TERMINATE_STALE_MAX_ATTEMPTS thì lần từ chối rơi xuống chỗ đặt CONFLICT bên dưới (một cửa phụ nằm ngoài user-service sẽ không bao giờ hội tụ).
      if (refusal?.code === "TERMINATE_SNAPSHOT_STALE" && attempt < TERMINATE_STALE_MAX_ATTEMPTS) {
        logger.warn({ message: "[ContractPayout] ending refused as stale - re-reading the figures and trying again", contractId, attempt, of: TERMINATE_STALE_MAX_ATTEMPTS });
        await awaitInFlightSessionSteps(contractId);
        await sleep(TERMINATE_STALE_PAUSE_MS);
        const again = await contractRepository.findById(contractId);
        const againPayable = again ? payableOrNull(again) : null;
        if (againPayable) {
          contract = againPayable;
          terms = await terminationTermsFor(againPayable.id, intent.reason);
          continue;
        }
      }
      if (refusal) {
        // payment-service từ chối TRƯỚC khi ghi gì. Thử lại chỉ lặp lại lần từ chối: đặt CONFLICT, cảnh báo, không thử lại.
        const note = `payment-service refused the termination (${refusal.code}): ${refusal.message}`;
        await sessionSettlementRepository.park(intent.rowId, CONFLICT_PREFIX, note);
        logger.error({ error: `[MoneyAttention] payment-service refused the contract ending (${refusal.code}) - parked CONFLICT, will not be retried`, contractId, message: refusal.message });
        throw Object.assign(codedError(`Việc kết thúc hợp đồng cần được kiểm tra thủ công: ${note}`, 409, CONTRACT_ENDING_CONFLICT), { cause: e });
      }
      const message = (e as Error).message;
      await sessionSettlementRepository.markFailed(intent.rowId, message);
      const row = await sessionSettlementRepository.findById(intent.rowId);
      const attempts = row?.attempts ?? 0;
      // Cùng ngưỡng với các bước cấp buổi (cảnh báo sớm ở SETTLEMENT_WARN_ATTEMPTS, báo động ở mức trần SETTLEMENT_MAX_ATTEMPTS và ở mọi lần sau đó). Việc kết thúc KHÔNG bị đặt chờ ở mức trần:
      // nó idempotent và tiếp tục được thử lại với back-off, vì đặt chờ sẽ làm nó không tự hoàn tất được khi payment-service chạy lại.
      const level = settlementAttemptLevel(attempts);
      logger.error({
        error: level === "CAP"
          ? "[MoneyAttention] Contract ending is still not confirmed by payment-service - needs a human"
          : level === "WARN"
            ? "[MoneyAttention] early warning: contract ending is still not confirmed by payment-service"
            : "Contract ending recorded but payment-service did not confirm it - will be retried",
        contractId,
        reason: intent.reason,
        attempts,
        message,
      });
      throw Object.assign(contractEndingError(), { cause: e });
    }
    }

    const malformed = invalidMoneyFigures(result);
    if (malformed) {
      // Các con số tự mâu thuẫn (paid > owed, unpaid != owed - paid ...). Không áp dụng gì và thử lại sẽ phát lại đúng câu trả lời đó.
      await sessionSettlementRepository.park(intent.rowId, NEEDS_RECONCILIATION_PREFIX, `malformed payment-service termination answer: ${malformed}`);
      logger.error({ error: "[MoneyAttention] payment-service's termination answer has contradicting figures - parked for a human, nothing applied", contractId, malformed });
      throw codedError(`Việc kết thúc hợp đồng cần được kiểm tra thủ công: ${malformed}`, 409, CONTRACT_ENDING_CONFLICT);
    }
    const conflict = replay ? null : invalidTerminationAnswer(result, intent.reason, terms.unresolvedSessions);
    if (conflict) {
      await sessionSettlementRepository.park(intent.rowId, CONFLICT_PREFIX, conflict);
      logger.error({ error: "[MoneyAttention] payment-service's termination answer disagrees with the recorded ending", contractId, conflict });
      throw codedError(`Việc kết thúc hợp đồng cần được kiểm tra thủ công: ${conflict}`, 409, CONTRACT_ENDING_CONFLICT);
    }
  }

  // c. Confirmed: flip the row and write the final status together.
  const target = statusFor(intent.reason);
  const seen: { written: ContractRow | null; current: ContractRow | null } = { written: null, current: null };
  try {
    await prisma.$transaction(async (tx) => {
      if (intent.rowId) await sessionSettlementRepository.settleOnce(intent.rowId, tx);
      const cur = await tx.contract.findUnique({ where: { id: contractId } });
      if (!cur) return;
      seen.current = cur;
      const isFinal = FINAL_CONTRACT_STATUSES.includes(cur.status);
      // Phát lại CÙNG lần kết thúc (hoàn thành tự nhiên -> sweep tất toán, một lần gỡ được thử lại) thì ổn và không ghi gì mới;
      // hợp đồng đã ở trạng thái cuối chỉ được hoàn tất với đúng lý do mà nó đã rời đi.
      const writable = !isFinal || (cur.status === target && cur.terminationReason == null);
      if (!writable) {
        if (cur.terminationReason !== intent.reason) {
          logger.warn(
            `[ContractPayout] ${contractId} already ${cur.status}/${cur.terminationReason ?? "no reason"} - money step ran for ${intent.reason}, status left as it was`,
          );
        }
        return;
      }
      const where = { id: cur.id, status: cur.status, paymentTransactionId: cur.paymentTransactionId };
      const data = { terminationReason: intent.reason as any, terminatedAt: new Date(), status: target, ...extra };
      const count = (await tx.contract.updateMany({ where, data })).count;
      if (count === 0) throw new StatusWriteRetry();
      if (hooks?.inStatusWrite) await hooks.inStatusWrite(tx, { contract: cur, terms });
      seen.written = cur;
    });
  } catch (e) {
    if (e instanceof StatusWriteRetry) throw e;
    // Tiền đã xác nhận nhưng lần ghi cuối lỗi: dòng vẫn chưa tất toán nên việc kết thúc vẫn ở ENDING và được lặp lại.
    if (intent.rowId) await sessionSettlementRepository.markFailed(intent.rowId, `status write failed: ${(e as Error).message}`);
    throw Object.assign(contractEndingError(), { cause: e });
  }

  if (seen.written) {
    // Hạn chế chỉ trên hợp đồng này không còn gì để hạn chế khi nó đã kết thúc (best-effort).
    await closeContractEpisodeOnContractEnd(contractId).catch((e) =>
      logger.warn(`[ContractPayout] ${contractId} ended but its contract-scope restriction could not be closed: ${(e as Error).message}`),
    );
    // Chỉ bây giờ, sau khi trạng thái và các thông báo đã commit, mới đẩy realtime / push. Lỗi ở đây chỉ mất lần đẩy, không bao giờ mất thông báo (đã lưu) hay việc kết thúc (đã ghi);
    // lỗi vẫn tới bên gọi như trước nay.
    if (hooks?.afterCommit) await hooks.afterCommit({ contract: seen.written, terms, result });
    return { reason: intent.reason, result, statusWritten: true, contract: seen.written, unresolvedSessions: terms.unresolvedSessions };
  }
  const after = (await contractRepository.findById(contractId)) ?? seen.current ?? fresh;
  return { reason: intent.reason, result, statusWritten: false, contract: after, unresolvedSessions: terms.unresolvedSessions };
}

/** Câu trả lời của payment-service phải là lần kết thúc đã ghi: cùng lý do, cùng số buổi bị giữ. */
function invalidTerminationAnswer(result: any, reason: TerminationReason, held: number): string | null {
  if (!result || typeof result !== "object") return "payment-service did not answer with a termination result";
  if (result.reason !== undefined && result.reason !== reason) {
    return `the ledger already settled this contract as ${result.reason}, but the recorded ending is ${reason}`;
  }
  const heldAnswered = Number(result.unresolved?.sessions ?? 0);
  if (heldAnswered !== held) {
    return `the ledger holds ${heldAnswered} unresolved session(s) for this contract, the recorded ending expects ${held}`;
  }
  return null;
}

/** Sổ cái từ chối việc kết thúc vì ảnh chụp cũ (TERMINATE_SNAPSHOT_STALE): lời gọi được lặp lại với số liệu đọc lại tối đa chừng này lần TỔNG CỘNG, rồi việc kết thúc bị đặt CONFLICT. */
export const TERMINATE_STALE_MAX_ATTEMPTS = 3;
const TERMINATE_STALE_PAUSE_MS = 100;

/** Chờ (giới hạn bởi SETTLEMENT_INFLIGHT_WAIT_MS) tới khi không còn bước tiền cấp buổi nào của hợp đồng đang được một bên chạy sống xử lý. */
async function awaitInFlightSessionSteps(contractId: string): Promise<void> {
  const until = Date.now() + INFLIGHT_WAIT_MS();
  while (Date.now() < until) {
    const rows = await sessionSettlementRepository.findUnsettledSessionMoney(contractId, prisma, { excludeHeld: true });
    if (!rows.some((r) => isLiveRow(r))) return;
    await sleep(100);
  }
}

/** Vòng đua điều kiện đọc lại và thử lại khi lần ghi có điều kiện thua; tối đa chừng này lần rồi ném lỗi. */
const MAX_TERMINATION_ATTEMPTS = 3;

/**
 * Tất toán tiền của một hợp đồng dứt điểm: hoàn cho client theo công thức của lý do và đưa mỗi bên về quyền lợi cuối cùng.
 */
export async function terminateContractMoney(
  contractId: string,
  reason: TerminationReason,
  extra?: TerminationStatusExtra,
): Promise<any> {
  return (await settleContractTermination(contractId, reason, extra))?.result ?? null;
}

/**
 * terminateContractMoney kèm các dữ kiện mà bên gọi cần báo kết quả từng hợp đồng (luồng gỡ khi khoá PT): trạng thái có được ghi bởi lần gọi NÀY không, và từ dòng nào.
 *
 * Trả null khi hợp đồng không tồn tại.
 *
 * Việc đổi trạng thái là thứ phải LUÔN hoàn tất khi hợp đồng đã xác nhận tồn tại: nếu không hợp đồng giữ nguyên trạng thái mãi và client có thể tiếp tục đặt lịch trên hợp đồng
 * không có gì phía sau. Chỉ lời gọi tiền là có điều kiện theo việc hợp đồng có thể trả tiền. Đó là MỘT lệnh UPDATE có điều kiện
 * `UPDATE ... WHERE status = <trạng thái đã đọc> AND payment_transaction_id = <giao dịch đã đọc>`: một khoản thanh toán kích hoạt hợp đồng PENDING_PAYMENT giữa lúc đọc và lúc ghi
 * làm lệnh ghi khớp 0 dòng thay vì đóng dấu CANCELLED lên hợp đồng đã có tiền ký quỹ, và vòng lặp bên dưới đọc lại, thấy hợp đồng ACTIVE đã trả, ghi và tất toán nó qua sổ cái.
 * Hợp đồng đã ở trạng thái cuối thì không bị ghi sang trạng thái cuối khác; lời gọi tiền vẫn được thực hiện (idempotent theo `CONTRACT_TERMINATE:<id>`) và chính nó sửa một hợp đồng đã trả
 * mà bị để CANCELLED không hoàn tiền.
 *
 * beginContractTermination ghi lần kết thúc (mili giây, dưới khoá), completeContractTermination thực hiện nó mà không giữ khoá; xem comment của hai hàm đó. `mode.takeover = false` là sweep.
 */
export async function settleContractTermination(
  contractId: string,
  reason: TerminationReason,
  extra?: TerminationStatusExtra,
  hooks?: TerminationHooks,
  mode: SettleMode = {},
): Promise<ContractTerminationResult | null> {
  for (let attempt = 1; attempt <= MAX_TERMINATION_ATTEMPTS; attempt++) {
    const intent = await beginContractTermination(contractId, reason, extra);
    if (!intent) return null;
    try {
      return await completeContractTermination(intent, hooks, mode);
    } catch (e) {
      if (e instanceof StatusWriteRetry) {
        logger.warn(
          `[ContractPayout] ${contractId} changed between read and write while terminating (${reason}), attempt ${attempt}/${MAX_TERMINATION_ATTEMPTS} - re-reading`,
        );
        continue;
      }
      throw e;
    }
  }
  throw new Error(`Contract ${contractId} kept changing while terminating (${reason}) - retry later`);
}

/**
 * Hỏi payment-service giải phóng phần còn giữ cho PT trên một hợp đồng ĐÃ KẾT THÚC. Do sweep holdback gọi (contractService.releaseDueHoldbacks). payment-service tự quyết từ sổ cái của nó
 * việc giải phóng đã đến hạn chưa (đã ghi việc kết thúc và không còn gì của hợp đồng chưa đối soát), chuyển tiền và trả lời đã chuyển gì và còn giữ gì; ở đây không tính hay gửi số tiền nào.
 * Idempotent bên payment-service (số tiền lấy từ HOLDBACK của chính hợp đồng, vốn bị giải phóng làm rỗng; câu trả lời cuối được lưu dưới `HOLDBACK_RELEASE:<contractId>`), nên thử lại sau khi sập không thể trả hai lần.
 * Ném lỗi khi thất bại, khác với giải ngân theo buổi là best-effort: sweep để hợp đồng chưa được đánh dấu và thử lại ở tick sau.
 */
export async function releaseHoldbackMoney(
  contractId: string,
): Promise<{ released: string; heldAfter: string; ended: boolean; reconciled: boolean; blockedBy?: unknown } | null> {
  const contract = payableOrNull(await contractRepository.findById(contractId));
  if (!contract) return null;
  return paymentClient.releaseHoldback({
    transactionId: contract.paymentTransactionId,
    parties: partiesOf(contract),
    label: `Contract ${contract.id} holdback`,
    idempotencyKey: `HOLDBACK_RELEASE:${contract.id}`,
  }, { entityOrigin: originOf(contract) });
}

/** Client sẽ nhận lại bao nhiêu nếu huỷ ngay bây giờ, và tiền đang ở đâu. */
export async function moneyBreakdown(
  contractId: string,
  /** Điều khoản của lần kết thúc đang xem trước (từ terminationTermsFor); bỏ qua thì dùng mặc định của payment-service. */
  terms?: TerminationTerms,
): Promise<any> {
  const contract = await contractRepository.findById(contractId);
  if (!contract) return null;
  assertNotSynthetic(contract);
  if (contract.price == null || contract.totalSessions <= 0) return null;

  const breakdown = await paymentClient.moneyBreakdown({
    // D77: nêu giao dịch thanh toán để payment-service tính các khoản đền đến muộn mà sổ cái giữ cho nó (trừ từ các buổi đã trả), chính các dữ kiện mà terminate dùng, nên báo giá bằng số được ghi có.
    ...(contract.paymentTransactionId ? { transactionId: contract.paymentTransactionId } : {}),
    price: contract.price.toString(),
    totalSessions: contract.totalSessions,
    usedSessions: Math.max(0, contract.usedSessions - (terms?.heldDelivered ?? 0)),
    // Cùng lý do với lời gọi terminate ở trên: bản xem trước "tôi nhận lại bao nhiêu ngay bây giờ" cũng phải loại các buổi đã đền khỏi phần pending mà nó báo giá.
    compensatedSessions: terms?.compensatedPaid ?? (await compensatedPaidFor(contract.id, contract.compensatedSessions)),
    rates: ratesOf(contract),
    ...(terms ? { reason: terms.reason, ...unresolvedArg(terms) } : {}),
  }, { entityOrigin: originOf(contract) });

  return {
    ...breakdown,
    contractId: contract.id,
    paid: Boolean(contract.paymentTransactionId),
    // Số sổ cái thật sự đã di chuyển, khác với số mà công thức nói lẽ ra phải có.
    actuallyReleased: {
      pt: contract.releasedToPt.toFixed(2),
      gym: contract.releasedToGym.toFixed(2),
      platform: contract.releasedToPlatform.toFixed(2),
    },
  };
}
