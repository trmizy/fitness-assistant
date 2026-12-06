// Đặt lịch và vòng đời buổi tập (đặt, xác nhận, báo xong, no-show, huỷ, dời lịch, tranh chấp). Mọi thao tác đổi trạng thái buổi hoặc đụng tới tiền
// đều chạy dưới khoá của PT/hợp đồng; tiền thật do payment-service di chuyển qua contract-payout.service.ts.
import { createHmac } from "crypto";
import { logger } from "@gym-coach/shared";
import {
  AuditEntityType,
  SessionStatus,
  SessionDisputeType,
  SessionMode,
  ContractStatus,
  DayOfWeek,
  Prisma,
} from "../generated/prisma";
import { sessionRepository } from "../repositories/session.repository";
import { contractRepository } from "../repositories/contract.repository";
import {
  releaseSessionMoney,
  releaseOrResolveSessionMoney,
  compensateNoShowMoney,
  isContractEnded,
  resolveUnresolvedSessionMoney,
  recordReleaseIntent,
  recordNoShowIntent,
  recordResolutionIntent,
} from "./contract-payout.service";
import { resolveSessionOutcome } from "./session-outcome";
import { availabilityRepository } from "../repositories/availability.repository";
import { profileRepository } from "../repositories/profile.repository";
import { notificationService } from "./notification.service";
import { contractService, getRemainingEntitlements } from "./contract.service";
import { toPtVisibleClientProfile } from "./contract-dto";
import { auditService } from "./audit.service";
import { ptFaultClientMessage, ptFaultPtMessage, readPtFaultMoney } from "./pt-fault-session-wording";
import { attachRefundStates } from "./session-refund-state";
import {
  withContractLock,
  withRunningContract,
  withPtScheduleLock,
  assertNotEnding,
  throwSessionRaceLost,
  contractEndedError,
  sessionAlreadyProcessedError,
  codedError,
  SESSION_STATE_NOT_ALLOWED,
  CONTRACT_ENDED,
  CONTRACT_ENDING,
} from "./contract-lock";
import { endOpenRoomCall } from "./open-room-call.service";
import { assertBeforeRulingClaim, assertCancelNotOverD77, assertEntryAllowed, assertNoCaseForOldDoor, assertPolicyEligibility, type CaseDecisionCtx } from "./dispute-case/execution-guard";
import { formatViDateTime } from "../utils/vi-datetime.util";
import { assertContractAcceptsClientAction, assertPtMayActOnContract, getBlockingRestriction } from "./pt-restriction.service";
import { BOOKING_LEAD_TIME_MS } from "./booking-policy";
import { enrichProfilesWithAuthNames, signOtherUserPhotosInMap } from "./profile.service";
import { assertNotSynthetic } from "./synthetic-guard.util";
import { assertGymMembershipCoversSession } from "./session-membership-guard";
import {
  BATCH_BOOKING_REJECTED,
  MAX_BATCH_SESSIONS,
  batchInternalProblems,
  batchStatus,
  localDayBounds,
  overCapSlots,
  type BatchSlotError,
  type SlotProblem,
} from "./session-booking-rules";

/**
 * Buổi online không còn CONFIRMED thì không còn phòng: kết thúc dòng cuộc gọi mà phòng có thể để lại
 * (xem open-room-call.service.ts để biết chuyện gì xảy ra khi không ai làm việc này).
 */
function closeRoomOf(session: { id: string; sessionMode: SessionMode | null }, reason: string): void {
  if (session.sessionMode === SessionMode.ONLINE) endOpenRoomCall(session.id, reason);
}

const DAY_MAP: Record<number, DayOfWeek> = {
  0: DayOfWeek.SUNDAY,
  1: DayOfWeek.MONDAY,
  2: DayOfWeek.TUESDAY,
  3: DayOfWeek.WEDNESDAY,
  4: DayOfWeek.THURSDAY,
  5: DayOfWeek.FRIDAY,
  6: DayOfWeek.SATURDAY,
};

function err(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

/** Đặt lịch và dời lịch dùng chung BOOKING_LEAD_TIME_MS. */
/** Không được yêu cầu dời lịch khi đã quá gần giờ bắt đầu GỐC (quy tắc không đổi). */
const RESCHEDULE_ORIGINAL_CUTOFF_MS = 12 * 60 * 60 * 1000;

export const RESCHEDULE_LEAD_TIME_TOO_SHORT = "RESCHEDULE_LEAD_TIME_TOO_SHORT";
export const SESSION_OUTSIDE_CONTRACT_VALIDITY = "SESSION_OUTSIDE_CONTRACT_VALIDITY";

/** Ném lỗi nếu buổi không bắt đầu sau ít nhất thời gian báo trước tính từ bây giờ. Một hàm kiểm duy nhất mà cả đặt lịch lẫn dời lịch gọi. */
function assertBookingLeadTime(startAt: Date, now: number, message: string, code?: string): void {
  if (startAt.getTime() - now < BOOKING_LEAD_TIME_MS) {
    throw code ? codedError(message, 400, code) : err(message, 400);
  }
}

/**
 * Buổi phải bắt đầu trong thời hạn hiệu lực của hợp đồng: không sau ngày kết thúc (và không trước ngày bắt đầu nếu có). Đặt lịch kiểm ngày kết thúc;
 * dời lịch cũng phải kiểm, nếu không một lần dời có thể đẩy buổi đã trả tiền qua ngày hợp đồng hết hạn.
 */
function assertWithinContractValidity(
  contract: { startDate?: Date | null; endDate?: Date | null },
  startAt: Date,
  message: string,
  code?: string,
): void {
  const outside =
    (contract.endDate != null && startAt > contract.endDate) ||
    (contract.startDate != null && startAt < contract.startDate);
  if (outside) throw code ? codedError(message, 400, code) : err(message, 400);
}

/**
 * Hợp đồng chứa buổi này đã kết thúc (hoàn thành, hết hạn, huỷ, ...). Các hành động sinh tiền của PT (hoặc sweep): huỷ muộn, nhận / khai no-show, trả lời báo cáo no-show,
 * báo buổi đã giao, vào phòng (nuôi sweep đến muộn / no-show) đều bị từ chối ở đó, để một buổi bị bỏ lại trên hợp đồng đã kết thúc không bao giờ kích hoạt
 * khoản đền hay khoản trả lần thứ hai. (Bản thân việc kết thúc đã huỷ các buổi như vậy, xem contract-session-closure.ts; đây là chốt chặn cho phần sót lại cũ và cho khoảng
 * giữa lúc việc kết thúc đọc và lúc nó ghi.)
 */
export { CONTRACT_ENDED, CONTRACT_ENDING };
/** Buổi không ở trạng thái mà hành động này xuất phát (request khác, sweep hay việc kết thúc hợp đồng đã đổi nó): 400 kèm mã máy đọc được, không bao giờ là một chuỗi trần. */
function stateNotAllowed(message: string) {
  return codedError(message, 400, SESSION_STATE_NOT_ALLOWED);
}
async function assertContractRunning(contractId: string, db?: Prisma.TransactionClient): Promise<void> {
  const contract = await contractRepository.findById(contractId, db);
  if (!contract) throw err("Không tìm thấy hợp đồng", 404);
  if (contract.status !== ContractStatus.ACTIVE) throw contractEndedError();
  // Việc kết thúc đã được chấp nhận nhưng tiền chưa xác nhận: không gì tạo hay đổi nghĩa vụ được chạy.
  await assertNotEnding(contractId, db);
}

/** How long the client has to confirm or dispute before the session auto-confirms. */
export const AUTO_CONFIRM_DAYS = Number(
  process.env.SESSION_AUTO_CONFIRM_DAYS ?? "3",
);
const AUTO_CONFIRM_MS = AUTO_CONFIRM_DAYS * 24 * 60 * 60 * 1000;

/**
 * Vòng 4 / Phase E1 — a grace window after scheduledStartAt before EITHER side may report the
 * other one no-show. Without this, a party arriving 2 minutes late could be reported the
 * instant the clock passed the scheduled time. Applies both directions — markNoShow (PT
 * reports client, or admits their own absence) and reportPtNoShow (client reports PT) —
 * neither is more lenient than the other.
 */
export const NO_SHOW_GRACE_MINUTES = Number(
  process.env.NO_SHOW_GRACE_MINUTES ?? "15",
);
const NO_SHOW_GRACE_MS = NO_SHOW_GRACE_MINUTES * 60 * 1000;

// ── Buổi online dạng phòng mở ("phòng họp", không phải cuộc gọi 1-1) ─────────────
// Phòng mở trước giờ bắt đầu để không bên nào phải bấm đúng giây, và đóng cứng tại scheduledEndAt (== scheduledStartAt + thời lượng buổi của chính hợp đồng),
// không có đuôi ân hạn khi đóng: buổi đang nói dở bị cắt đúng như một cuộc Meet/Teams thật. ROOM_LATE_GRACE_MS cố ý dùng lại NO_SHOW_GRACE_MINUTES (cùng 15 phút,
// cùng một chỗ chỉnh) thay vì hằng số thứ hai: "ân hạn hợp lý sau giờ bắt đầu là bao lâu" là một câu hỏi chính sách, không phải hai con số phải tự giữ đồng bộ.
export const ROOM_OPEN_BEFORE_MINUTES = Number(
  process.env.ROOM_OPEN_BEFORE_MINUTES ?? "15",
);
const ROOM_OPEN_BEFORE_MS = ROOM_OPEN_BEFORE_MINUTES * 60 * 1000;
const ROOM_LATE_GRACE_MS = NO_SHOW_GRACE_MS;

/** Việc claim giao buổi chuyển buổi từ trạng thái nào sang trạng thái nào (luôn sang COMPLETED), xem sessionRepository.claimDelivery. */
export interface DeliveryTransition {
  from: SessionStatus[];
  extra?: Record<string, unknown>;
}

/** Collaborators of {@link deductQuotaOnce}, injectable so the once-only rule is testable. */
export interface QuotaDeps {
  /**
   * Compare-and-set trên buổi. Bản thật (sessionRepository.claimDelivery) chạy trên transaction có khoá hợp đồng `tx`, đổi trạng thái khi có transition và báo hợp đồng đã kết thúc
   * hay chưa (`endedAtClaim`: giá trị là thứ việc kết thúc đã GIỮ). Trả boolean trơn là dạng cũ.
   */
  claimDeduction: (
    sessionId: string,
    contractId: string,
    tx?: Prisma.TransactionClient,
    transition?: DeliveryTransition,
  ) => Promise<boolean | { claimed: boolean; endedAtClaim: boolean }>;
  /** `tx` = transaction có khoá hợp đồng của quyết định: bộ đếm commit hoặc rollback CÙNG với việc claim. */
  incrementSession: (contractId: string, tx?: Prisma.TransactionClient) => Promise<unknown>;
  /**
   * Ghi dòng Ý ĐỊNH của bước tiền trong transaction của quyết định, để "buổi này đã giao" và "phải giải ngân" là một sự thật. Vắng mặt (unit test dùng dep giả):
   * không ghi gì; bước tiền bên dưới tự ghi.
   */
  recordMoneyIntent?: (tx: Prisma.TransactionClient, contractId: string, sessionId: string, endedAtClaim?: boolean, caseDecisionId?: string) => Promise<void>;
  checkAndCompleteContract: (contractId: string) => Promise<unknown>;
  /** Chạy SAU khi quyết định đã commit, không khoá và không transaction quanh nó (nó gọi payment-service). */
  releaseMoney: (contractId: string, sessionId: string, endedAtClaim?: boolean) => Promise<void>;
  /**
   * Chạy QUYẾT ĐỊNH (claim + bộ đếm + ý định) như MỘT transaction ngắn dưới khoá hợp đồng, để một việc kết thúc đang diễn ra chụp {buổi đã dùng, đã giải ngân, đang chờ / tranh chấp}
   * hoàn toàn trước hoặc hoàn toàn sau nó, và hợp đồng đã ghi việc kết thúc thì từ chối nó (409 CONTRACT_ENDING). Không có (unit test) thì các bước chạy tuần tự.
   */
  exclusive?: <T>(contractId: string, fn: (tx?: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
}

/**
 * Dispute Case: phần CaseDecision executor thêm vào việc claim giao buổi. Vắng mặt (mọi bên gọi khác): không đổi gì.
 *  - beforeClaim: chạy TRONG transaction quyết định có khoá hợp đồng, sau bước kiểm "đang kết thúc?" và TRƯỚC compare-and-set.
 *  - caseDecisionId: ghi vào request_snapshot của ý định (dòng buổi nhận nó qua `extra` của transition).
 *  - afterDecisionCommitted: ĐIỂM CHÈN CHO TEST, được await giữa quyết định đã commit và bước tiền của nó.
 */
export interface QuotaHooks {
  beforeClaim?: (tx: Prisma.TransactionClient) => Promise<void>;
  caseDecisionId?: string;
  afterDecisionCommitted?: () => Promise<void>;
}

const defaultQuotaDeps: QuotaDeps = {
  claimDeduction: async (id, contractId, tx, transition) => {
    if (!tx) throw new Error("claimDeduction needs the contract-locked transaction");
    return sessionRepository.claimDelivery(tx, id, contractId, transition);
  },
  incrementSession: (id, tx) => contractRepository.incrementSession(id, tx),
  recordMoneyIntent: (tx, contractId, sessionId, endedAtClaim, caseDecisionId) => recordReleaseIntent(tx, contractId, sessionId, endedAtClaim, caseDecisionId),
  checkAndCompleteContract: (id) => contractService.checkAndCompleteContract(id),
  // Với hợp đồng đã KẾT THÚC (mọi lý do), buổi đã giao được tất toán trên giá trị payment-service đã GIỮ cho nó; với hợp đồng đang chạy thì là giải ngân thường.
  releaseMoney: (contractId, sessionId, endedAtClaim) => releaseOrResolveSessionMoney(contractId, sessionId, endedAtClaim),
  exclusive: (contractId, fn) => withContractLock(contractId, (tx) => fn(tx)),
};

/**
 * Trừ đúng một buổi khỏi hạn mức của hợp đồng, một lần duy nhất, và trả phần tiền của buổi đó.
 *
 * `claimDeduction` là một update có điều kiện trên `sessionDeducted` (false -> true), và nếu có `transition` thì cả trên TRẠNG THÁI buổi, báo có thật sự claim được dòng không;
 * bộ đếm hợp đồng chỉ tăng KHI đó. Hai lần xác nhận đồng thời, một lần thử lại, hay xác nhận thủ công đua với sweep auto-confirm hoặc phán quyết admin
 * vì vậy vẫn chỉ tốn của client một buổi, và buổi đã huỷ / tranh chấp / tất toán trong lúc đó không bao giờ bị ghi đè.
 *
 * Việc giải ngân treo trên cùng lần claim, trong cùng bước có khoá hợp đồng. Hạn mức và tiền là hai góc nhìn của một sự thật ("buổi này đã giao"), nên gắn cả hai vào một
 * compare-and-swap duy nhất là thứ chặn thử lại trả PT hai lần cho một buổi, và xếp thứ tự việc giải ngân với một lần kết thúc hợp đồng đồng thời.
 * (Bước kiểm hoàn thành chạy SAU bước này: nó có thể tự kết thúc hợp đồng, việc đó lấy cùng một khoá.)
 *
 * Trả true khi lần gọi này là lần đã trừ hạn mức.
 */
export async function deductQuotaOnce(
  sessionId: string,
  contractId: string,
  deps: QuotaDeps = defaultQuotaDeps,
  transition?: DeliveryTransition,
  hooks?: QuotaHooks,
): Promise<boolean> {
  const exclusive = deps.exclusive ?? (async <T>(_c: string, fn: (tx?: Prisma.TransactionClient) => Promise<T>) => fn());
  let endedAtClaim: boolean | undefined;
  // QUYẾT ĐỊNH: claim + bộ đếm + ý định tiền commit cùng nhau trong một transaction ngắn, và khoá được nhả TRƯỚC khi gọi payment-service
  // (sập sau đó để lại ý định bền được lặp lại với cùng khoá; sập trước đó không để lại gì vì claim, bộ đếm và ý định rollback cùng nhau).
  const won = await exclusive(contractId, async (tx) => {
    if (tx) await assertNotEnding(contractId, tx); // D59: the ending is recorded but unconfirmed - nothing is delivered / released now
    if (hooks?.beforeClaim) {
      if (!tx) throw new Error("beforeClaim needs the contract-locked transaction");
      await hooks.beforeClaim(tx); // slice 2: the CaseDecision guard, under the same lock, before the compare-and-set
    }
    const claim = await deps.claimDeduction(sessionId, contractId, tx, transition);
    const claimed = typeof claim === "boolean" ? claim : claim.claimed;
    if (!claimed) return false;
    endedAtClaim = typeof claim === "boolean" ? undefined : claim.endedAtClaim;
    await deps.incrementSession(contractId, tx); // same transaction: the ending's snapshot sees the claim AND the count
    if (tx && deps.recordMoneyIntent) await deps.recordMoneyIntent(tx, contractId, sessionId, endedAtClaim, hooks?.caseDecisionId);
    return true;
  });
  if (!won) return false;
  if (hooks?.afterDecisionCommitted) await hooks.afterDecisionCommitted();
  // Bước tiền (idempotent theo khoá của ý định; thất bại được ghi trên dòng và thử lại, không bao giờ mất).
  await deps.releaseMoney(contractId, sessionId, endedAtClaim);
  // After the lock: completing the contract takes it.
  await deps.checkAndCompleteContract(contractId);
  return true;
}

/** 409 - the client already has a REQUESTED/CONFIRMED session (with any PT) overlapping the slot. */
export const CLIENT_SCHEDULE_CONFLICT = "CLIENT_SCHEDULE_CONFLICT";

/**
 * Nửa phía client của quy tắc slot: client không thể ở hai buổi cùng lúc, kể cả với hai PT khác nhau. Khi truyền `tx` (luôn nằm trong withPtScheduleLock) thì khoá lịch của chính client
 * được lấy trước, nên hai lần đặt đồng thời với hai PT khác nhau (giữ hai khoá PT khác nhau) vẫn được tuần tự hoá ở đây.
 */
async function assertClientSlotFree(
  clientUserId: string,
  startAt: Date,
  endAt: Date,
  actor: "CLIENT" | "PT",
  excludeSessionId?: string,
  tx?: Prisma.TransactionClient,
): Promise<void> {
  if (tx) await sessionRepository.lockClientSchedule(tx, clientUserId);
  const conflict = await sessionRepository.findClientConflict(clientUserId, startAt, endAt, excludeSessionId, tx);
  if (conflict) {
    throw codedError(
      actor === "CLIENT"
        ? "Bạn đã có một buổi tập khác (đang chờ duyệt hoặc đã xác nhận) trùng khung giờ này"
        : "Học viên đã có một buổi tập khác trùng khung giờ này",
      409,
      CLIENT_SCHEDULE_CONFLICT,
    );
  }
}

/** 409: CHÍNH người đó đã có buổi còn sống ở vai trò KHÁC (PT cũng tập như client, hoặc client cũng là PT) trùng slot. Trùng cùng vai trò giữ câu trả lời riêng
 *  (CLIENT_SCHEDULE_CONFLICT / 409 trơn). */
export const SCHEDULE_CONFLICT_OTHER_ROLE = "SCHEDULE_CONFLICT_OTHER_ROLE";

type CrossRoleParty = "PT" | "CLIENT";

/**
 * Bên nào của một buổi PT<->client đang bận ở vai trò KHÁC trong [startAt, endAt), hoặc null.
 *  - PT bận khi là CLIENT của buổi người khác (findClientConflict theo id của PT);
 *  - client bận khi là PT của buổi người khác (findConflict theo id của client).
 * Cùng các trạng thái sống và quy tắc chồng lấn với kiểm cùng vai trò (REQUESTED + CONFIRMED, hai đầu chạm nhau không tính là chồng);
 * `statuses` thu hẹp cho đường xác nhận, vốn chỉ tính CONFIRMED. `excludeSessionId` là buổi đang được dời. Khi có `tx`, khoá `user-schedule` của CẢ HAI user được lấy trước, theo thứ tự id đã sắp.
 */
async function findCrossRoleBusyParty(p: {
  ptUserId: string;
  clientUserId: string;
  startAt: Date;
  endAt: Date;
  excludeSessionId?: string;
  statuses?: SessionStatus[];
  tx?: Prisma.TransactionClient;
}): Promise<CrossRoleParty | null> {
  if (p.ptUserId === p.clientUserId) return null;
  if (p.tx) await sessionRepository.lockUserSchedules(p.tx, [p.ptUserId, p.clientUserId]);
  const ptAsClient = await sessionRepository.findClientConflict(p.ptUserId, p.startAt, p.endAt, p.excludeSessionId, p.tx, p.statuses);
  if (ptAsClient) return "PT";
  const clientAsPt = await sessionRepository.findConflict(p.clientUserId, p.startAt, p.endAt, p.excludeSessionId, p.statuses, p.tx);
  return clientAsPt ? "CLIENT" : null;
}

function crossRoleMessage(busy: CrossRoleParty, actor: "CLIENT" | "PT"): string {
  if (busy === "PT") {
    return actor === "PT"
      ? "Bạn đang có một buổi tập khác với tư cách học viên trùng khung giờ này"
      : "Huấn luyện viên này đang bận một buổi tập khác (với tư cách học viên) trùng khung giờ này";
  }
  return actor === "CLIENT"
    ? "Bạn đang có một buổi dạy (với tư cách huấn luyện viên) trùng khung giờ này"
    : "Học viên đang có một buổi dạy khác (với tư cách huấn luyện viên) trùng khung giờ này";
}

/** Ném 409 SCHEDULE_CONFLICT_OTHER_ROLE khi một trong hai bên đang bận ở vai trò khác (xem findCrossRoleBusyParty). */
async function assertNoCrossRoleConflict(p: {
  ptUserId: string;
  clientUserId: string;
  startAt: Date;
  endAt: Date;
  actor: "CLIENT" | "PT";
  excludeSessionId?: string;
  statuses?: SessionStatus[];
  tx?: Prisma.TransactionClient;
}): Promise<void> {
  const busy = await findCrossRoleBusyParty(p);
  if (busy) throw codedError(crossRoleMessage(busy, p.actor), 409, SCHEDULE_CONFLICT_OTHER_ROLE);
}

/**
 * Giới hạn theo ngày (session-booking-rules.ts): client chỉ được có tối đa MAX_CLIENT_SESSIONS_PER_DAY buổi còn sống (REQUESTED tính như CONFIRMED) bắt đầu trong cùng một ngày địa phương,
 * qua mọi PT. Phải chạy trong transaction đặt lịch: khoá lịch của client được lấy ở đây (vào lại được nếu assertClientSlotFree đã lấy) nên hai lần đặt đồng thời, kể cả với hai PT
 * khác nhau giữ hai khoá PT khác nhau, được đếm lần lượt. Dời lịch áp cùng giới hạn cho ngày đích: `excludeSessionId` là buổi đang dời, không tính vào ngày đích của chính nó.
 * Không có `tx` (kiểm lúc nhận request) thì không khoá; kiểm lúc chấp nhận chạy dưới khoá và mới là bản có thẩm quyền.
 */
async function assertClientDailyCap(
  clientUserId: string,
  startAt: Date,
  tx?: Prisma.TransactionClient,
  excludeSessionId?: string,
): Promise<void> {
  if (tx) await sessionRepository.lockClientSchedule(tx, clientUserId);
  const { from, to } = localDayBounds(startAt);
  const existing = await sessionRepository.findClientActiveStartsBetween(clientUserId, from, to, tx, excludeSessionId);
  const problem = overCapSlots(existing, [startAt]).get(0);
  if (problem) throw codedError(problem.message, problem.status, problem.code!);
}

/**
 * Mọi thứ của một lần đặt không phụ thuộc slot cụ thể: quyền sở hữu hợp đồng / trạng thái / hình thức buổi. Dùng chung cho bookSession và bookSessionsBatch để hai nơi không lệch nhau.
 * Trả hợp đồng; `data.sessionMode` được điền từ hợp đồng khi bên gọi bỏ trống.
 */
async function loadContractForBooking(
  clientUserId: string,
  contractId: string,
  data: { sessionMode?: string },
) {
  const contract = await contractRepository.findById(contractId);
  if (!contract) throw err("Không tìm thấy hợp đồng", 404);

  // Must be the client of this contract
  if (contract.clientUserId !== clientUserId) {
    throw err("Bạn không có quyền thực hiện thao tác này", 403);
  }
  assertNotSynthetic(contract);

  // PT bị hạn chế (tạm đình chỉ hoặc bị cấm) không nhận buổi mới: hợp đồng vẫn ACTIVE nhưng là PAUSED_BY_ADMIN. Từ chối có mã máy đọc được; kiểm lại dưới khoá PT bên dưới.
  // Cũng từ chối khi CHÍNH hợp đồng này bị hạn chế riêng (phạm vi CONTRACT): hợp đồng khác của PT không bị ảnh hưởng.
  await assertContractAcceptsClientAction(contract, "BOOK_SESSION");

  // Contract must be ACTIVE
  if (contract.status !== ContractStatus.ACTIVE) {
    throw err("Hợp đồng chưa có hiệu lực hoặc đã kết thúc", 400);
  }

  // BR-28: session mode must match contract mode
  if (contract.sessionMode) {
    if (!data.sessionMode) {
      data.sessionMode = contract.sessionMode as string;
    } else if (data.sessionMode !== contract.sessionMode) {
      throw codedError(
        `Hình thức buổi tập phải khớp với hợp đồng (hợp đồng này là buổi ${
          contract.sessionMode === "ONLINE" ? "trực tuyến" : "trực tiếp"
        })`,
        400,
        "SESSION_MODE_MISMATCH",
      );
    }
  }
  return contract;
}

/**
 * Các kiểm tra theo slot của một lần đặt không cần khoá (dữ liệu tĩnh / đổi chậm): slot ở tương lai, cách ít nhất 24 giờ, nằm trong thời hạn hợp đồng, trong giờ PT đã công bố và không
 * rơi vào ngày bị chặn. Ném lỗi ở lần thất bại đầu tiên. `ptAvailability` là các dòng lịch tuần của PT, bên gọi đọc một lần.
 */
async function assertSlotAllowedForBooking(
  contract: { ptUserId: string; endDate?: Date | null; gymId?: string | null; clientUserId?: string },
  ptAvailability: Array<{ dayOfWeek: DayOfWeek; isActive: boolean; startTime: string; endTime: string }>,
  startAt: Date,
  endAt: Date,
  sessionMode?: string | null,
): Promise<void> {
  // Must be in the future
  if (startAt <= new Date()) {
    throw err("Không thể đặt buổi tập trong quá khứ", 400);
  }

  // BR-30: must be booked at least 24 hours in advance
  assertBookingLeadTime(startAt, Date.now(), "Buổi tập cần được đặt trước ít nhất 24 giờ");

  // Check contract date range
  if (contract.endDate && startAt > contract.endDate) {
    throw err("Ngày buổi tập vượt quá ngày kết thúc hợp đồng", 400);
  }

  // Kiểm lịch rảnh của PT. PT chưa từng công bố lịch tuần trước đây bị coi là đặt được ở BẤT KỲ giờ nào ("không công bố giờ = không ràng buộc"), đúng ngược với nghĩa của một lịch rỗng.
  // Đã đảo lại: không có giờ công bố thì chặn hẳn việc đặt, kèm thông báo rõ lý do cho client.
  if (ptAvailability.length === 0) {
    throw err("Huấn luyện viên chưa công bố lịch rảnh — chưa thể đặt lịch", 400);
  }
  const dayOfWeek = DAY_MAP[startAt.getDay()];
  const timeStr = `${String(startAt.getHours()).padStart(2, "0")}:${String(startAt.getMinutes()).padStart(2, "0")}`;
  const endTimeStr = `${String(endAt.getHours()).padStart(2, "0")}:${String(endAt.getMinutes()).padStart(2, "0")}`;

  const matchingSlot = ptAvailability.find(
    (a) =>
      a.dayOfWeek === dayOfWeek &&
      a.isActive &&
      a.startTime <= timeStr &&
      a.endTime >= endTimeStr,
  );
  if (!matchingSlot) {
    throw err("Thời gian này nằm ngoài khung giờ rảnh của huấn luyện viên", 400);
  }

  // Check blocked dates
  const dayStart = new Date(startAt);
  dayStart.setHours(0, 0, 0, 0);
  const dayEnd = new Date(startAt);
  dayEnd.setHours(23, 59, 59, 999);
  const exceptions = await availabilityRepository.findExceptions(contract.ptUserId, dayStart, dayEnd);
  if (exceptions.length > 0) {
    throw err("Huấn luyện viên không có lịch trống vào ngày này", 400);
  }

  // Buổi tại chi nhánh gym cần gói thành viên của client (đang hiệu lực hoặc gia hạn đang xếp hàng) vào ngày đó.
  if (contract.gymId && contract.clientUserId) {
    await assertGymMembershipCoversSession({ gymId: contract.gymId, clientUserId: contract.clientUserId }, startAt, sessionMode);
  }
}

/**
 * Các quy tắc slot mà một lần đặt phải thoả: trong giờ PT đã công bố, không rơi vào ngày bị chặn, và không chồng với buổi khác.
 *
 * Tách ra để dời lịch ép đúng những gì đặt lịch ép. Hai bản kiểm sẽ lệch nhau, và độ lệch đó hiện ra thành một trainer bị đặt trùng lịch.
 */
async function assertSlotBookable(
  ptUserId: string,
  startAt: Date,
  endAt: Date,
  excludeSessionId?: string,
  db?: Prisma.TransactionClient,
): Promise<void> {
  // `db` (khi được truyền) chỉ đi vào phần kiểm xung đột: phần duy nhất cần chạy trên CÙNG connection đang giữ advisory lock của PT, để kết quả nguyên tử với lần ghi tiếp theo.
  // Các lần đọc lịch rảnh / ngoại lệ bên dưới là dữ liệu chỉ đọc, đổi chậm, không có lý do đúng đắn nào phải đi qua transaction.
  const conflict = await sessionRepository.findConflict(
    ptUserId,
    startAt,
    endAt,
    excludeSessionId,
    undefined,
    db,
  );
  if (conflict) throw err("Khung giờ này trùng với một buổi tập khác", 409);

  // Cùng cách đảo như bookSession: không có giờ công bố thì chặn thay vì cho phép mọi thứ, để dời lịch không thể đưa PT vào slot ngoài những gì họ đã (hoặc chưa) công bố.
  const ptAvailability = await availabilityRepository.findByPT(ptUserId);
  if (ptAvailability.length === 0) {
    throw err("Huấn luyện viên chưa công bố lịch rảnh — chưa thể dời lịch", 400);
  }

  const dayOfWeek = DAY_MAP[startAt.getDay()];
  const hhmm = (d: Date) =>
    `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const slot = ptAvailability.find(
    (a) =>
      a.dayOfWeek === dayOfWeek &&
      a.isActive &&
      a.startTime <= hhmm(startAt) &&
      a.endTime >= hhmm(endAt),
  );
  if (!slot) throw err("Thời gian này nằm ngoài khung giờ rảnh của huấn luyện viên", 400);

  const dayStart = new Date(startAt);
  dayStart.setHours(0, 0, 0, 0);
  const dayEnd = new Date(startAt);
  dayEnd.setHours(23, 59, 59, 999);
  const exceptions = await availabilityRepository.findExceptions(ptUserId, dayStart, dayEnd);
  if (exceptions.length > 0) throw err("Huấn luyện viên nghỉ vào ngày này", 400);
}

/**
 * Một buổi DISPUTED có thể tới đây từ hai hướng: disputeSession (client tranh chấp điều PT báo là đã giao) hoặc nhánh DENY của respondToNoShowReport (PT phủ nhận báo cáo no-show của client).
 * Hướng đầu chỉ cần COMPLETED/CANCELLED. Hướng sau cần kết quả thứ ba: xác nhận client đúng được tất toán giống hệt nhánh PT tự nhận của markNoShow (đền tiền mặt, hạn mức không đụng);
 * chỉ CANCELLED thì client không được đền cho việc PT vắng mặt mà admin vừa xác nhận có thật, và giá trị buổi mà một no-show tự nhận luôn trả ra thì biến mất tuỳ đường nào tới đây.
 */
export async function resolveDisputeCore(
  sessionId: string,
  adminId: string,
  resolution: "COMPLETED" | "CANCELLED" | "PT_NO_SHOW_CONFIRMED",
  note: string,
  ctx?: CaseDecisionCtx,
) {
  assertEntryAllowed(ctx); // T0 (slice 2): with the flag on, only a verified CaseDecision reaches the rulings below
  if (!note?.trim()) throw err("Cần nhập ghi chú giải quyết", 400);
  if (resolution !== "COMPLETED" && resolution !== "CANCELLED" && resolution !== "PT_NO_SHOW_CONFIRMED") {
    throw err("Kết quả giải quyết không hợp lệ", 400);
  }

  const session = await sessionRepository.findById(sessionId);
  if (!session) throw err("Không tìm thấy buổi tập", 404);
  const contractHead = await contractRepository.findById(session.contractId);
  assertNotSynthetic(contractHead);
  if (session.status !== SessionStatus.DISPUTED) {
    throw err("Buổi tập này không ở trạng thái đang khiếu nại", 400);
  }

  // Buổi bị tranh chấp của hợp đồng đã KẾT THÚC (mọi lý do) là buổi mà payment-service đã GIỮ giá trị lúc kết thúc; phán quyết này tất toán khoản giữ đó (DELIVERED / NOT_DELIVERED) thay vì các bước hạn mức /
  // đền no-show thông thường. Phán quyết được claim bằng MỘT compare-and-swap từ DISPUTED (hai admin không phán hai kiểu được, và không gì khác như confirm, cancel ghi đè được), và việc "hợp đồng đã kết thúc chưa?"
  // được đọc ngay trong bước đó dưới khoá hợp đồng, nên có thứ tự so với việc kết thúc đang diễn ra. Phán quyết (CAS trạng thái) và Ý ĐỊNH của bước tiền cùng commit trong transaction ngắn đó;
  // bước tiền chạy sau khi nhả khoá, idempotent theo khoá của ý định. Hợp đồng đã ghi việc kết thúc nhưng chưa xác nhận thì từ chối phán quyết (409 CONTRACT_ENDING).
  const claimRuling = async (
    next: SessionStatus,
    extra: Record<string, unknown>,
    intent: (tx: Prisma.TransactionClient, endedAtClaim: boolean) => Promise<void>,
    money: (endedAtClaim: boolean) => Promise<void>,
  ) => {
    const endedAtClaim = await withContractLock(session.contractId, async (tx) => {
      await assertNotEnding(session.contractId, tx);
      // CaseDecision + chốt chặn D77, dưới CHÍNH khoá này và TRƯỚC compare-and-set bên dưới. Không có ctx = lối cũ: không làm gì ở đây.
      await assertPolicyEligibility(tx, session.contractId); // D-NEW-12: every door (the old route and every retry included), fail-closed, before anything is written
      await assertNoCaseForOldDoor(tx, ctx, sessionId); // D65 track B: the old door never rules over a Case (T0 off included). After the policy guard so that guard's answers are unchanged.
      await assertBeforeRulingClaim(tx, ctx, sessionId, resolution);
      await assertCancelNotOverD77(tx, sessionId, resolution); // I6 = A: every door, not only the Case executor
      const contract = await contractRepository.findById(session.contractId, tx);
      const won = await sessionRepository.transitionStatus(sessionId, [SessionStatus.DISPUTED], next, { ...extra, ...(ctx ? { resolvedByCaseDecisionId: ctx.caseDecisionId } : {}) }, tx);
      if (!won) throw sessionAlreadyProcessedError("Buổi tập này đã được phân xử");
      const ended = !!contract && isContractEnded(contract);
      await intent(tx, ended);
      return ended;
    });
    if (ctx?.afterDecisionCommitted) await ctx.afterDecisionCommitted(); // TEST SEAM: a crash between the committed decision and its money step
    await money(endedAtClaim);
    return { updated: await sessionRepository.findById(sessionId), endedAtClaim };
  };

  if (resolution === "PT_NO_SHOW_CONFIRMED") {
    const noShowFields = {
      resolvedBy: adminId,
      resolutionNote: note.trim(),
      resolvedAt: new Date(),
      ptNotes: "Quản trị viên xác nhận huấn luyện viên vắng mặt",
      // Vòng 4 / Phase E2 — counts toward the client's right to terminate after 3.
      ptAtFault: true,
    };
    let moneyAnswer: unknown;
    const { updated, endedAtClaim } = await claimRuling(
      SessionStatus.NO_SHOW,
      noShowFields,
      async (tx, ended) => {
        if (ended) await recordResolutionIntent(tx, session.contractId, sessionId, "NOT_DELIVERED", ctx?.caseDecisionId);
        else await recordNoShowIntent(tx, session.contractId, sessionId, ctx?.caseDecisionId);
      },
      async (ended) => {
        if (ended) {
          // PT không đến: giá trị đã giữ cho buổi này trả về client. Không có khoản đền no-show riêng (sẽ trả cùng một buổi hai lần) và không kiểm hoàn thành (hợp đồng đã kết thúc).
          await resolveUnresolvedSessionMoney(session.contractId, sessionId, "NOT_DELIVERED");
        } else {
          // Cùng cách tất toán với nhánh PT tự nhận của markNoShow: đền tiền mặt, tính cho ba bên theo tỷ lệ, hạn mức của client không bị đụng.
          moneyAnswer = await compensateNoShowMoney(session.contractId, sessionId);
        }
      },
    );
    // After the lock: completing the contract takes the same lock.
    if (!endedAtClaim) await contractService.checkAndCompleteContract(session.contractId);

    // Thông báo chỉ gửi sau khi bước tiền đã có câu trả lời, và chỉ nêu số tiền khi biết.
    const adminLead = "Quản trị viên xác nhận huấn luyện viên vắng mặt.";
    for (const userId of [session.clientUserId, session.ptUserId]) {
      await notificationService
        .create({
          userId,
          text:
            userId === session.clientUserId
              ? ptFaultClientMessage(adminLead, readPtFaultMoney(moneyAnswer))
              : ptFaultPtMessage(adminLead),
          eventType: "SESSION_DISPUTE_RESOLVED",
          entityType: "SESSION",
          entityId: sessionId,
          link: userId === session.clientUserId ? "/client/wallet" : "/pt/schedule",
        })
        .catch(() => {});
    }

    return { ...updated, quotaDeducted: false };
  }

  const rulingStatus = resolution === "COMPLETED" ? SessionStatus.COMPLETED : SessionStatus.CANCELLED;
  const rulingFields = {
    resolvedBy: adminId,
    resolutionNote: note.trim(),
    resolvedAt: new Date(),
    ...(resolution === "COMPLETED"
      ? { completedAt: new Date() }
      : { cancelledBy: "ADMIN", cancellationReason: note.trim() }),
  };
  let deducted = false;
  let updated: Awaited<ReturnType<typeof sessionRepository.findById>>;
  if (resolution === "COMPLETED") {
    // Chỉ phán quyết COMPLETED mới tốn của client một buổi (và với hợp đồng đã kết thúc thì giải ngân giá trị đang giữ). Phán quyết CHÍNH LÀ lần claim giao buổi:
    // DISPUTED -> COMPLETED và việc claim hạn mức là một update (F3), nên không có khoảnh khắc nào buổi được "phán đã giao" mà chưa bị tính cũng chưa được trả.
    deducted = await deductQuotaOnce(
      sessionId,
      session.contractId,
      undefined,
      { from: [SessionStatus.DISPUTED], extra: { ...rulingFields, ...(ctx ? { resolvedByCaseDecisionId: ctx.caseDecisionId } : {}) } },
      {
        // Chốt chặn D-NEW-12 + CaseDecision, dưới khoá hợp đồng, trước compare-and-set, cũng áp dụng cho route cũ (không ctx).
        beforeClaim: async (tx) => {
          await assertPolicyEligibility(tx, session.contractId);
          await assertNoCaseForOldDoor(tx, ctx, sessionId); // D65 track B (after the policy guard, whose answers stay as they were)
          await assertBeforeRulingClaim(tx, ctx, sessionId, resolution);
        },
        caseDecisionId: ctx?.caseDecisionId,
        afterDecisionCommitted: ctx?.afterDecisionCommitted,
      },
    );
    if (!deducted) throw sessionAlreadyProcessedError("Buổi tập này đã được phân xử");
    updated = await sessionRepository.findById(sessionId);
  } else {
    // "Không giao": không tiêu thụ gì, nên với hợp đồng đã kết thúc, giá trị đang giữ được hoàn cho client.
    const ruled = await claimRuling(
      rulingStatus,
      rulingFields,
      async (tx, ended) => {
        if (ended) await recordResolutionIntent(tx, session.contractId, sessionId, "NOT_DELIVERED", ctx?.caseDecisionId);
      },
      async (ended) => {
        if (ended) await resolveUnresolvedSessionMoney(session.contractId, sessionId, "NOT_DELIVERED");
      },
    );
    updated = ruled.updated;
  }

  for (const userId of [session.clientUserId, session.ptUserId]) {
    await notificationService
      .create({
        userId,
        text: `Quản trị viên đã phân xử buổi tập: ${resolution === "COMPLETED" ? "tính là đã hoàn thành" : "huỷ, không trừ buổi"}`,
        eventType: "SESSION_DISPUTE_RESOLVED",
        entityType: "SESSION",
        entityId: sessionId,
        link: userId === session.clientUserId ? "/client/booking" : "/pt/schedule",
      })
      .catch(() => {});
  }

  return { ...updated, quotaDeducted: deducted };
}

export const bookingService = {
  // ── Client books a session ──────────────────────────────────────
  async bookSession(
    clientUserId: string,
    contractId: string,
    data: {
      scheduledDate: string; // "2026-03-25"
      scheduledTime: string; // "09:00"
      sessionMode?: string;
      location?: string;
      notes?: string;
    },
  ) {
    const contract = await loadContractForBooking(clientUserId, contractId, data);

    // Parse thời gian. Thời lượng CHỈ lấy từ snapshot đã đóng băng của chính hợp đồng, không bao giờ từ body request: client gọi thẳng API từng đặt được vd 180 phút cho gói bán 60 phút.
    const durationMin = contract.sessionDurationMinutes ?? 60;
    const startAt = new Date(`${data.scheduledDate}T${data.scheduledTime}:00`);
    if (isNaN(startAt.getTime())) {
      throw err("Ngày giờ không hợp lệ", 400);
    }
    const endAt = new Date(startAt.getTime() + durationMin * 60 * 1000);

    // Per-slot checks that need no lock: future, 24 h notice, contract validity, PT hours, blocked days.
    const ptAvailability = await availabilityRepository.findByPT(contract.ptUserId);
    await assertSlotAllowedForBooking(contract, ptAvailability, startAt, endAt, data.sessionMode);

    // Kiểm giới hạn số buổi và kiểm xung đột thời gian của PT phải chạy lại ngay tại đây, trong cùng khoá với lần tạo: mọi thứ kiểm ở trên (ngày, lịch rảnh PT, ngày bị chặn) là dữ liệu tĩnh / đổi chậm
    // nên không cần kiểm lại dưới khoá, nhưng "hợp đồng có bao nhiêu buổi đang hoạt động" và "PT đã có gì trong slot này chưa" đều có thể đổi giữa hai request đồng thời. Không có khoá thì hai request đều đọc
    // trạng thái trước khi ghi, đều thấy còn chỗ và cùng tạo: bán quá một hợp đồng, hoặc PT bị đặt trùng.
    const session = await withPtScheduleLock(contract.ptUserId, contractId, async (tx) => {
      // Vòng 4 / Phase A3: `contract` above was read BEFORE the lock was ever acquired — by
      // the time we're in here, another session on this same contract may have completed or
      // been compensated (raising usedSessions/compensatedSessions) without that ever
      // reaching this stale copy. countActiveByContract was already reading fresh via `tx`;
      // checking a fresh count against a stale contract defeats the lock's own purpose, since
      // half the comparison still reflects pre-lock state. Re-read on this transaction's own
      // connection so both sides of the comparison are equally fresh.
      const freshContract = await contractRepository.findById(contractId, tx);
      if (!freshContract) throw err("Không tìm thấy hợp đồng", 404);
      // The ending may have been recorded since the unlocked check above (D59: refused, not queued).
      if (freshContract.status !== ContractStatus.ACTIVE) throw contractEndedError();
      await assertNotEnding(contractId, tx);
      // Việc đình chỉ lấy cùng khoá này: một lần đặt đã qua bước kiểm ở trên trước khi PT bị đình chỉ không thể tạo buổi sau khi việc đình chỉ đã huỷ các buổi của PT.
      await assertContractAcceptsClientAction(contract, "BOOK_SESSION", tx);

      // Một buổi thành NO_SHOW cộng compensatedSessions + 1 trong transaction CỦA NÓ (dưới khoá HỢP ĐỒNG, không phải khoá PT này). Nên đọc số buổi đang hoạt động TRƯỚC và hợp đồng SAU:
      // một no-show commit giữa hai lần đọc sẽ bị đếm hai lần (vừa đang hoạt động vừa đã tiêu thụ): chặt hơn, không bao giờ dư một buổi. (Đọc ngược thứ tự thì để lọt một buổi.)
      const activeSessionCount = await sessionRepository.countActiveByContract(contractId, tx);
      const entitled = (await contractRepository.findById(contractId, tx)) ?? freshContract;
      if (getRemainingEntitlements(entitled) <= activeSessionCount) {
        throw err("Hợp đồng đã dùng hết số buổi", 400);
      }

      // MỘT khoá lịch cho mỗi người, cả hai bên, theo thứ tự đã sắp: khoá PT -> khoá hợp đồng -> các khoá user-schedule.
      await sessionRepository.lockUserSchedules(tx, [contract.ptUserId, clientUserId]);
      const conflict = await sessionRepository.findConflict(
        contract.ptUserId,
        startAt,
        endAt,
        undefined,
        undefined,
        tx,
      );
      if (conflict) {
        throw err("Khung giờ này trùng với một buổi tập khác", 409);
      }
      await assertClientSlotFree(clientUserId, startAt, endAt, "CLIENT", undefined, tx);
      // Cross-role: the PT may be a client elsewhere at this hour, the client may be teaching.
      await assertNoCrossRoleConflict({ ptUserId: contract.ptUserId, clientUserId, startAt, endAt, actor: "CLIENT", tx });
      // Giới hạn theo ngày: các buổi REQUESTED + CONFIRMED (+ còn sống khác) của client trong ngày này, dưới khoá của client.
      await assertClientDailyCap(clientUserId, startAt, tx);

      return sessionRepository.create(
        {
          contractId,
          clientUserId,
          ptUserId: contract.ptUserId,
          sessionMode: (data.sessionMode as SessionMode) || SessionMode.OFFLINE,
          scheduledStartAt: startAt,
          scheduledEndAt: endAt,
          location: data.location,
          notes: data.notes,
        },
        tx,
      );
    });

    // Notify PT
    await notificationService
      .create({
        userId: contract.ptUserId,
        text: "Học viên vừa gửi yêu cầu đặt buổi tập",
        eventType: "SESSION_BOOKED",
        entityType: "SESSION",
        entityId: session.id,
        // NOTIF-01: a booked session is confirmed/declined on the PT's schedule, not in the contracts list.
        link: "/pt/schedule",
      })
      .catch(() => {});

    return session;
  },

  // ── Client đặt nhiều buổi cùng lúc (được hoặc mất tất cả) ──────
  // /**
  //  * POST /sessions/batch. Mỗi slot chịu đúng các quy tắc của một lần đặt đơn (báo trước 24 giờ, thời hạn hợp đồng, giờ PT / ngày bị chặn, PT trùng lịch, client trùng với các PT KHÁC,
  //  * giới hạn theo ngày tính cùng các slot khác của lô) cộng thêm: không có slot trùng / chồng nhau trong lô, và lô phải nằm trong số buổi còn lại của hợp đồng. MỘT transaction dưới cùng các khoá như bookSession:
  //  * hoặc mọi buổi được tạo hoặc không buổi nào; từ chối liệt kê lý do theo từng slot (`slotErrors`). PT nhận MỘT thông báo tổng hợp, không phải mỗi buổi một cái.
  //  */
  async bookSessionsBatch(
    clientUserId: string,
    contractId: string,
    data: {
      slots: Array<{ scheduledDate: string; scheduledTime: string }>;
      sessionMode?: string;
      location?: string;
      notes?: string;
    },
  ) {
    const slots = Array.isArray(data?.slots) ? data.slots : [];
    if (slots.length === 0) {
      throw codedError("Hãy chọn ít nhất một khung giờ để đặt", 400, "BATCH_EMPTY");
    }
    if (slots.length > MAX_BATCH_SESSIONS) {
      throw codedError(`Mỗi lần chỉ đặt được tối đa ${MAX_BATCH_SESSIONS} buổi`, 400, "BATCH_TOO_LARGE");
    }

    const contract = await loadContractForBooking(clientUserId, contractId, data);
    const durationMin = contract.sessionDurationMinutes ?? 60;

    const rows = slots.map((slot, index) => {
      const scheduledDate = String(slot?.scheduledDate ?? "");
      const scheduledTime = String(slot?.scheduledTime ?? "");
      const valid = /^\d{4}-\d{2}-\d{2}$/.test(scheduledDate) && /^\d{2}:\d{2}$/.test(scheduledTime);
      const startAt = valid ? new Date(`${scheduledDate}T${scheduledTime}:00`) : new Date(NaN);
      const endAt = new Date(startAt.getTime() + durationMin * 60 * 1000);
      return { index, scheduledDate, scheduledTime, startAt, endAt };
    });

    // Problems found per slot index; the first one found for a slot is the one reported.
    const problems = new Map<number, SlotProblem>();
    const flag = (index: number, problem: SlotProblem) => {
      if (!problems.has(index)) problems.set(index, problem);
    };
    const buildRejection = () => {
      const slotErrors: BatchSlotError[] = [...problems.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([index, p]) => ({
          index,
          scheduledDate: rows[index].scheduledDate,
          scheduledTime: rows[index].scheduledTime,
          ...p,
        }));
      return Object.assign(
        codedError(
          `Chưa đặt được: ${slotErrors.length}/${rows.length} khung giờ không hợp lệ. Chưa có buổi nào được tạo — hãy bỏ hoặc đổi các khung giờ báo lỗi rồi đặt lại.`,
          batchStatus(slotErrors),
          BATCH_BOOKING_REJECTED,
        ),
        { slotErrors },
      );
    };

    // 1. Slots that are not even a real date/time, then repeated / overlapping picks inside the batch.
    for (const r of rows) {
      if (isNaN(r.startAt.getTime())) flag(r.index, { status: 400, message: "Ngày giờ không hợp lệ" });
    }
    const wellFormed = rows.filter((r) => !isNaN(r.startAt.getTime()));
    const internal = batchInternalProblems(wellFormed.map((r) => r.startAt), durationMin);
    internal.forEach((p, i) => flag(wellFormed[i].index, p));

    // 2. The lock-free per-slot rules, identical to bookSession's.
    const ptAvailability = await availabilityRepository.findByPT(contract.ptUserId);
    for (const r of wellFormed) {
      try {
        await assertSlotAllowedForBooking(contract, ptAvailability, r.startAt, r.endAt, data.sessionMode);
      } catch (e: any) {
        flag(r.index, { status: e?.status ?? 400, code: e?.code, message: e?.message ?? "Khung giờ không hợp lệ", ...(e?.details ? { details: e.details } : {}) });
      }
    }

    // 3. The racy rules, under the same locks as bookSession, all in ONE transaction.
    const created = await withPtScheduleLock(contract.ptUserId, contractId, async (tx) => {
      const freshContract = await contractRepository.findById(contractId, tx);
      if (!freshContract) throw err("Không tìm thấy hợp đồng", 404);
      if (freshContract.status !== ContractStatus.ACTIVE) throw contractEndedError();
      await assertNotEnding(contractId, tx);
      await assertContractAcceptsClientAction(contract, "BOOK_SESSION", tx);

      // Quota (same read order as bookSession): live sessions first, then the entitlement.
      const activeSessionCount = await sessionRepository.countActiveByContract(contractId, tx);
      const entitled = (await contractRepository.findById(contractId, tx)) ?? freshContract;
      const remaining = getRemainingEntitlements(entitled) - activeSessionCount;
      if (remaining <= 0) throw err("Hợp đồng đã dùng hết số buổi", 400);

      // Khoá user-schedule của cả hai bên (đã sắp) trước mọi lần đọc phía client: khoá PT -> khoá hợp đồng -> khoá user.
      await sessionRepository.lockUserSchedules(tx, [contract.ptUserId, clientUserId]);

      const candidates = wellFormed.filter((r) => !problems.has(r.index));
      // The batch (together with what the contract already holds) may not exceed the remaining sessions.
      candidates.forEach((r, i) => {
        if (i >= remaining) {
          flag(r.index, {
            status: 400,
            message: `Hợp đồng chỉ còn ${remaining} buổi có thể đặt — hãy bỏ bớt ${candidates.length - remaining} khung giờ.`,
          });
        }
      });

      for (const r of candidates) {
        if (problems.has(r.index)) continue;
        if (await sessionRepository.findConflict(contract.ptUserId, r.startAt, r.endAt, undefined, undefined, tx)) {
          flag(r.index, { status: 409, message: "Khung giờ này trùng với một buổi tập khác" });
          continue;
        }
        if (await sessionRepository.findClientConflict(clientUserId, r.startAt, r.endAt, undefined, tx)) {
          flag(r.index, {
            status: 409,
            code: CLIENT_SCHEDULE_CONFLICT,
            message: "Bạn đã có một buổi tập khác (đang chờ duyệt hoặc đã xác nhận) trùng khung giờ này",
          });
          continue;
        }
        const busy = await findCrossRoleBusyParty({ ptUserId: contract.ptUserId, clientUserId, startAt: r.startAt, endAt: r.endAt, tx });
        if (busy) {
          flag(r.index, { status: 409, code: SCHEDULE_CONFLICT_OTHER_ROLE, message: crossRoleMessage(busy, "CLIENT") });
        }
      }

      // Giới hạn theo ngày kể cả chính lô: các buổi còn sống của client trong từng ngày này, cộng các buổi của lô.
      const stillOk = candidates.filter((r) => !problems.has(r.index));
      if (stillOk.length > 0) {
        const times = stillOk.map((r) => r.startAt.getTime());
        const from = localDayBounds(new Date(Math.min(...times))).from;
        const to = localDayBounds(new Date(Math.max(...times))).to;
        const existing = await sessionRepository.findClientActiveStartsBetween(clientUserId, from, to, tx);
        overCapSlots(existing, stillOk.map((r) => r.startAt)).forEach((p, i) => flag(stillOk[i].index, p));
      }

      if (problems.size > 0) throw buildRejection();

      const out = [];
      for (const r of wellFormed) {
        out.push(
          await sessionRepository.create(
            {
              contractId,
              clientUserId,
              ptUserId: contract.ptUserId,
              sessionMode: (data.sessionMode as SessionMode) || SessionMode.OFFLINE,
              scheduledStartAt: r.startAt,
              scheduledEndAt: r.endAt,
              location: data.location,
              notes: data.notes,
            },
            tx,
          ),
        );
      }
      return out;
    });

    // Notify the PT once for the whole batch.
    await notificationService
      .create({
        userId: contract.ptUserId,
        text:
          created.length === 1
            ? "Học viên vừa gửi yêu cầu đặt buổi tập"
            : `Học viên vừa gửi yêu cầu đặt ${created.length} buổi tập`,
        eventType: "SESSION_BOOKED",
        entityType: "SESSION",
        entityId: created[0].id,
        link: "/pt/schedule",
      })
      .catch(() => {});

    return created;
  },

  // ── PT confirms a session ───────────────────────────────────────
  /**
   * Vòng 4 / Phase A2: this used to check status/conflict once, outside any lock, then write
   * unconditionally — no re-check against contract.status/endDate/ptSuspended/entitlement at
   * all, and not run inside withPtScheduleLock the way bookSession is, so two confirms for two
   * sessions in the same PT slot could both pass the conflict check before either committed.
   * The cheap 404/403 checks below stay outside the lock (no point paying lock-acquisition
   * cost for a request that is invalid regardless); everything the lock exists to protect is
   * re-read fresh, on the transaction's own connection, INSIDE it.
   */
  async confirmSession(sessionId: string, ptUserId: string) {
    const session = await sessionRepository.findById(sessionId);
    if (!session) throw err("Không tìm thấy buổi tập", 404);
    if (session.ptUserId !== ptUserId) throw err("Bạn không có quyền thực hiện thao tác này", 403);
    if (session.status !== SessionStatus.REQUESTED) {
      throw err("Không thể xác nhận buổi tập ở trạng thái hiện tại", 400);
    }

    await withPtScheduleLock(session.ptUserId, session.contractId, async (tx) => {
      const freshSession = await tx.session.findUnique({ where: { id: sessionId } });
      if (!freshSession) throw err("Không tìm thấy buổi tập", 404);
      if (freshSession.status !== SessionStatus.REQUESTED) {
        throw err("Không thể xác nhận buổi tập ở trạng thái hiện tại", 400);
      }

      const contract = await contractRepository.findById(freshSession.contractId, tx);
      if (!contract) throw err("Không tìm thấy hợp đồng", 404);
      if (contract.status !== ContractStatus.ACTIVE) {
        throw err("Hợp đồng không còn hiệu lực", 409);
      }
      await assertNotEnding(contract.id, tx); // D59
      if (contract.endDate && contract.endDate < new Date()) {
        throw err("Hợp đồng đã hết hạn", 409);
      }

      // Restricted mode (same lock the suspension takes): a suspended PT confirms nothing.
      await assertPtMayActOnContract(ptUserId, freshSession.contractId, tx);

      // Buổi này đang REQUESTED, một trong năm trạng thái mà countActiveByContract coi là còn giữ chỗ, nên đã nằm trong activeSessionCount, và xác nhận nó (REQUESTED -> CONFIRMED, cùng là trạng thái "giữ chỗ")
      // không thêm chỗ giữ mới. Câu hỏi ở đây không phải "còn chỗ cho thêm một buổi không" (`<=`) của bookSession mà là "quyền lợi còn bao phủ mọi thứ đã cam kết, kể cả buổi này không":
      // chỉ chặn khi quyền lợi đã tụt hẳn xuống dưới số đã giữ (vd một buổi khác của hợp đồng đã hoàn thành / được đền kể từ lúc buổi này được yêu cầu, dùng hết quyền lợi mà buổi này trông cậy).
      const activeSessionCount = await sessionRepository.countActiveByContract(contract.id, tx);
      if (getRemainingEntitlements(contract) < activeSessionCount) {
        throw err("Hợp đồng không còn đủ quyền lợi cho buổi tập này", 409);
      }

      // BR-31: block if PT already has a CONFIRMED session in same slot — re-checked on tx.
      const conflict = await sessionRepository.findConflict(
        freshSession.ptUserId,
        freshSession.scheduledStartAt,
        freshSession.scheduledEndAt,
        freshSession.id,
        [SessionStatus.CONFIRMED],
        tx,
      );
      if (conflict) {
        throw err("Huấn luyện viên đã có một buổi tập khác trong khung giờ này", 409);
      }
      // Chéo vai trò (quy tắc BR-31: chỉ buổi CONFIRMED chặn việc xác nhận): PT không phải client ở nơi khác giờ này và client không đang dạy. Cả hai khoá user-schedule (đã sắp) được lấy bên trong.
      await assertNoCrossRoleConflict({
        ptUserId: freshSession.ptUserId,
        clientUserId: freshSession.clientUserId,
        startAt: freshSession.scheduledStartAt,
        endAt: freshSession.scheduledEndAt,
        actor: "PT",
        excludeSessionId: freshSession.id,
        statuses: [SessionStatus.CONFIRMED],
        tx,
      });

      const won = await sessionRepository.transitionStatus(
        sessionId,
        [SessionStatus.REQUESTED],
        SessionStatus.CONFIRMED,
        undefined,
        tx,
      );
      if (!won) throw sessionAlreadyProcessedError("Buổi tập đã được xử lý");
    });

    const updated = await sessionRepository.findById(sessionId);

    await notificationService
      .create({
        userId: session.clientUserId,
        text: "Huấn luyện viên đã xác nhận buổi tập của bạn",
        eventType: "SESSION_CONFIRMED",
        entityType: "SESSION",
        entityId: sessionId,
        link: "/client/booking",
      })
      .catch(() => {});

    return updated;
  },

  // ── PT báo buổi đã giao ─────────────────────────
  // /**
  //  * Chuyển buổi sang PENDING_CLIENT_CONFIRMATION thay vì COMPLETED. Lời PT một mình không còn tiêu hạn mức của client: client xác nhận, tranh chấp, hoặc job auto-confirm tất toán sau AUTO_CONFIRM_DAYS.
  //  */
  async completeSession(sessionId: string, ptUserId: string, ptNotes?: string) {
    const session = await sessionRepository.findById(sessionId);
    if (!session) throw err("Không tìm thấy buổi tập", 404);
    if (session.ptUserId !== ptUserId) throw err("Bạn không có quyền thực hiện thao tác này", 403);
    await assertPtMayActOnContract(ptUserId, session.contractId); // restricted mode: no "report completed" while suspended
    await assertContractRunning(session.contractId); // L2: said first - an ended contract's session is not reportable at all (re-checked under the lock below)
    if (session.status !== SessionStatus.CONFIRMED) {
      throw stateNotAllowed("Không thể hoàn thành buổi tập ở trạng thái hiện tại");
    }
    // "Hoàn thành" nghĩa là cả buổi đã diễn ra: chặn theo scheduledEndAt (không phải scheduledStartAt), khác các kiểm no-show bên dưới chỉ cần xác lập rằng thời điểm có người phải tới đã qua.
    // Trước đây không gì ép điều này: PT báo buổi đã giao vài giây sau khi xác nhận, rất lâu trước khi buổi tập diễn ra.
    if (session.scheduledEndAt.getTime() > Date.now()) {
      throw err("Chưa tới giờ kết thúc buổi tập — chưa thể báo hoàn thành", 400);
    }

    const deadline = new Date(Date.now() + AUTO_CONFIRM_MS);
    // Báo cáo hoàn thành mới chỉ được ghi khi PT còn được hành động trên hợp đồng ĐANG CHẠY, quyết định dưới cùng khoá PT mà việc đình chỉ / cấm lấy (nên "PT bị cấm lúc T" và
    // "báo cáo này được tạo trước T" là một sự thật có thứ tự), và chỉ từ CONFIRMED (buổi đã huỷ / bị gọi tắt / tất toán trong lúc đó không bao giờ bị ghi đè).
    await withPtScheduleLock(session.ptUserId, session.contractId, async (tx) => {
      await assertPtMayActOnContract(ptUserId, session.contractId, tx);
      await assertContractRunning(session.contractId, tx);
      const won = await sessionRepository.transitionStatus(
        sessionId,
        [SessionStatus.CONFIRMED],
        SessionStatus.PENDING_CLIENT_CONFIRMATION,
        { ptNotes: ptNotes || undefined, clientConfirmDeadline: deadline },
        tx,
      );
      if (!won) throw sessionAlreadyProcessedError("Buổi tập đã được xử lý");
    });
    const updated = await sessionRepository.findById(sessionId);
    closeRoomOf(session, "session_completed_by_pt");

    await notificationService
      .create({
        userId: session.clientUserId,
        text: `PT đã báo hoàn thành buổi tập. Vui lòng xác nhận trước ${deadline.toLocaleDateString("vi-VN")} — quá hạn hệ thống sẽ tự xác nhận.`,
        eventType: "SESSION_PENDING_CONFIRMATION",
        entityType: "SESSION",
        entityId: sessionId,
        link: "/client/booking",
      })
      .catch(() => {});

    return updated;
  },

  // ── Client confirms the session actually happened ───────────────
  async clientConfirmSession(sessionId: string, clientUserId: string) {
    const session = await sessionRepository.findById(sessionId);
    if (!session) throw err("Không tìm thấy buổi tập", 404);
    if (session.clientUserId !== clientUserId) throw err("Bạn không có quyền thực hiện thao tác này", 403);
    if (session.status !== SessionStatus.PENDING_CLIENT_CONFIRMATION) {
      throw err("Không thể xác nhận buổi tập ở trạng thái hiện tại", 400);
    }

    // Việc xác nhận LÀ bước chuyển trạng thái: một compare-and-set từ PENDING_CLIENT_CONFIRMATION sang COMPLETED, đồng thời claim hạn mức. Buổi đã huỷ / tranh chấp / phán / tất toán
    // trong lúc đó khớp 0 dòng: không bao giờ bị ghi đè, và không hạn mức hay tiền nào di chuyển cho nó.
    const deducted = await deductQuotaOnce(sessionId, session.contractId, undefined, {
      from: [SessionStatus.PENDING_CLIENT_CONFIRMATION],
      extra: { completedAt: new Date() },
    });
    const updated = await sessionRepository.findById(sessionId);
    if (!deducted) {
      // A second click / a retry of the confirmation that already won is not an error ...
      if (updated?.status === SessionStatus.COMPLETED && updated.sessionDeducted) return { ...updated, quotaDeducted: false };
      // ... but a session that went another way (disputed, cancelled, ruled) cannot be confirmed any more.
      throw err("Không thể xác nhận buổi tập ở trạng thái hiện tại", 409);
    }

    await notificationService
      .create({
        userId: session.ptUserId,
        text: "Khách hàng đã xác nhận buổi tập",
        eventType: "SESSION_COMPLETED",
        entityType: "SESSION",
        entityId: sessionId,
        link: "/pt/schedule",
      })
      .catch(() => {});

    return { ...updated, quotaDeducted: deducted };
  },

  // ── Client disputes what the PT reported ────────────────────────
  async disputeSession(
    sessionId: string,
    clientUserId: string,
    reason: string,
  ) {
    if (!reason?.trim()) throw err("Cần nhập lý do khiếu nại", 400);

    const session = await sessionRepository.findById(sessionId);
    if (!session) throw err("Không tìm thấy buổi tập", 404);
    if (session.clientUserId !== clientUserId) throw err("Bạn không có quyền thực hiện thao tác này", 403);
    if (session.status !== SessionStatus.PENDING_CLIENT_CONFIRMATION) {
      throw err("Không thể khiếu nại buổi tập ở trạng thái hiện tại", 400);
    }

    // Vòng 4 / Phase E4 — audit/admin-screen only: PENDING_CLIENT_CONFIRMATION is entered from
    // two different origins (completeSession's "it happened", or markNoShow's "client
    // no-show" — see that function's own ptNotes: "Client no-show"), and disputeSession is the
    // shared exit for both. ptNotes is the only signal distinguishing which one this is.
    const disputeType: SessionDisputeType =
      session.ptNotes === "Client no-show"
        ? SessionDisputeType.CLIENT_NO_SHOW_CLAIM
        : SessionDisputeType.DELIVERY_DISPUTE;

    // Hạn mức cố ý không đụng: admin quyết trong resolveDispute.
    // Chỉ từ PENDING_CLIENT_CONFIRMATION: một lần xác nhận đã thắng cuộc đua đã tất toán buổi rồi.
    const disputed = await sessionRepository.transitionStatus(
      sessionId,
      [SessionStatus.PENDING_CLIENT_CONFIRMATION],
      SessionStatus.DISPUTED,
      { disputeReason: reason.trim(), disputedAt: new Date(), disputeType },
    );
    if (!disputed) throw sessionAlreadyProcessedError("Buổi tập đã được xử lý - không thể khiếu nại nữa");
    const updated = await sessionRepository.findById(sessionId);

    await notificationService
      .create({
        userId: session.ptUserId,
        text: "Khách hàng đã khiếu nại buổi tập — chờ quản trị viên phân xử",
        eventType: "SESSION_DISPUTED",
        entityType: "SESSION",
        entityId: sessionId,
        link: "/pt/schedule",
      })
      .catch(() => {});

    return updated;
  },

  // ── Admin phán một buổi bị tranh chấp ───────────────────────────
  // /** Lối cũ (route, scripts): phần lõi của phán quyết không có CaseDecision. Khi cờ bật thì bị T0 từ chối. */
  async resolveDispute(
    sessionId: string,
    adminId: string,
    resolution: "COMPLETED" | "CANCELLED" | "PT_NO_SHOW_CONFIRMED",
    note: string,
  ) {
    return resolveDisputeCore(sessionId, adminId, resolution, note);
  },

  /** Sessions waiting on this client's confirmation (what the client must act on). */
  async listPendingConfirmation(clientUserId: string) {
    return sessionRepository.findByStatusForUser(clientUserId, [
      SessionStatus.PENDING_CLIENT_CONFIRMATION,
    ]);
  },

  // Các buổi mà client đã báo PT là no-show, đang chờ PT phản hồi.
  async listNoShowReportsForPT(ptUserId: string) {
    return sessionRepository.findByStatusForPT(ptUserId, [
      SessionStatus.PT_NO_SHOW_REPORTED,
    ]);
  },

  /** N15B-06: the PT's sessions that are over but still CONFIRMED - shown as "Cần chốt buổi" with the Hoàn thành action. */
  async listAwaitingCompletionForPT(ptUserId: string) {
    return sessionRepository.findAwaitingCompletionByPT(ptUserId);
  },

  async listDisputed() {
    return sessionRepository.findDisputed();
  },

  // ── Cancel session (either party) ──────────────────────────────
  async cancelSession(sessionId: string, userId: string, reason: string) {
    if (!reason?.trim()) throw err("Cần nhập lý do huỷ", 400);

    const session = await sessionRepository.findById(sessionId);
    if (!session) throw err("Không tìm thấy buổi tập", 404);
    if (session.clientUserId !== userId && session.ptUserId !== userId) {
      throw err("Bạn không có quyền thực hiện thao tác này", 403);
    }
    // Không ai huỷ (và nên không ai bị tính phí / được đền) một buổi của hợp đồng đã kết thúc. Nói trước: hợp đồng đã kết thúc được báo CONTRACT_ENDED kể cả khi việc kết thúc đã tự huỷ chính buổi này.
    await assertContractRunning(session.contractId);
    if (
      session.status !== SessionStatus.REQUESTED &&
      session.status !== SessionStatus.CONFIRMED
    ) {
      throw stateNotAllowed("Không thể huỷ buổi tập ở trạng thái hiện tại");
    }

    const isClient = userId === session.clientUserId;
    const otherUserId = isClient ? session.ptUserId : session.clientUserId;

    // Chế độ hạn chế áp dụng khi PT tự huỷ. CLIENT huỷ khi PT bị hạn chế thì không mất gì: dòng FORCE_MAJEURE của ma trận chung (giữ hạn mức, không phí, không trả).
    if (!isClient) await assertPtMayActOnContract(userId, session.contractId);
    const ptRestricted = isClient && (await getBlockingRestriction({ id: session.contractId, ptUserId: session.ptUserId })) !== null;

    // REQUESTED (chưa từng xác nhận): chưa cam kết gì nên ma trận không áp dụng (cùng cách phân biệt như addException với buổi chưa xác nhận): chỉ huỷ, không tiền hay hạn mức nào.
    if (session.status === SessionStatus.REQUESTED) {
      // Vòng 4 / Phase A1: CAS on the read-above status, not an unconditional write — a
      // second concurrent cancel (or anything else that moved this session on) gets `false`
      // here and must stop, not repeat whatever this branch already decided.
      const won = await sessionRepository.transitionStatus(
        sessionId,
        [SessionStatus.REQUESTED],
        SessionStatus.CANCELLED,
        { cancelledBy: userId, cancellationReason: reason.trim(), sessionDeducted: false },
      );
      if (!won) await throwSessionRaceLost(session.contractId);
      const updated = await sessionRepository.findById(sessionId);
      await notificationService
        .create({
          userId: otherUserId,
          text: isClient ? "Khách đã huỷ một buổi tập chưa xác nhận." : "Huấn luyện viên đã huỷ một buổi tập chưa xác nhận.",
          eventType: "SESSION_CANCELLED",
          entityType: "SESSION",
          entityId: sessionId,
          link: isClient ? "/pt/contracts" : "/client/booking",
        })
        .catch(() => {});
      return updated;
    }

    // CONFIRMED — money-flow plan 3.1: routed through the single shared matrix
    // (session-outcome.ts) instead of deciding independently, so a PT cancelling directly
    // here produces the SAME outcome as blocking the whole date via addException. Before this
    // fix, a PT cancelling here NEVER compensated the client regardless of notice — the exact
    // incentive problem the plan describes.
    // F4 / D56: the state check, the session write, the quota charge and the money step are ONE critical section on
    // the contract (withRunningContract). A contract ending takes the same lock, so its snapshot of {used /
    // compensated sessions, released amounts} is taken either wholly before this cancel or wholly after it - and
    // after it this cancel is refused (409 CONTRACT_ENDED) instead of charging / compensating a contract that has
    // already been settled. The notice window is measured at the moment the decision is made, inside the lock.
    //
    // Vòng 4 / Phase A1 - the CAS below is still what makes two concurrent cancels of ONE session cost one charge:
    // `updateStatus` used to be an unconditional write, so both read CONFIRMED, both wrote CANCELLED and both ran the
    // DEDUCT branch (a double increment can push usedSessions + compensatedSessions past totalSessions, which
    // payment-service's validate() throws on, blocking the termination for good). Only the winner runs any side
    // effect; the loser gets 409 SESSION_ALREADY_PROCESSED (or CONTRACT_ENDED when the ending beat it).
    //
    // Phase 0 / D58: the DECISION - the status CAS, the quota charge and the INTENT of the money step - commits as one
    // short transaction (all on `tx`); the lock is released BEFORE payment-service is called. The money step then runs
    // idempotently on the intent's key; a crash in between leaves the durable intent for the sweep / the ending to repeat.
    const outcome = await withRunningContract(session.contractId, async (tx) => {
      // Quyết định của chủ sản phẩm: không có ân hạn 24 giờ, kết quả không còn phụ thuộc buổi còn cách bao xa.
      const decided = resolveSessionOutcome({
        actor: isClient ? (ptRestricted ? "FORCE_MAJEURE" : "CLIENT") : "PT",
        event: "CANCEL",
      });
      const won = await sessionRepository.transitionStatus(
        sessionId,
        [SessionStatus.CONFIRMED],
        decided.sessionStatus,
        {
          cancelledBy: userId,
          cancellationReason: reason.trim(),
          sessionDeducted: decided.clientQuotaEffect === "DEDUCT",
        },
        tx,
      );
      if (!won) await throwSessionRaceLost(session.contractId);

      // Cùng thứ tự mà deductQuotaOnce dùng (tính phí, rồi giải ngân/đền; bước kiểm hoàn thành chạy sau khoá).
      if (decided.clientQuotaEffect === "DEDUCT") {
        await contractRepository.incrementSession(session.contractId, tx);
      }
      if (decided.ptPayout) await recordReleaseIntent(tx, session.contractId, sessionId, false);
      if (decided.clientCompensation) await recordNoShowIntent(tx, session.contractId, sessionId);
      return decided;
    });
    if (outcome.ptPayout) await releaseSessionMoney(session.contractId, sessionId);
    const cancelMoneyAnswer: unknown = outcome.clientCompensation
      ? await compensateNoShowMoney(session.contractId, sessionId)
      : undefined;
    closeRoomOf(session, "session_cancelled");
    // After the lock: completing the contract takes the same lock.
    if (outcome.clientQuotaEffect === "DEDUCT" || outcome.ptPayout || outcome.clientCompensation) {
      await contractService.checkAndCompleteContract(session.contractId);
    }

    const updated = await sessionRepository.findById(sessionId);

    await notificationService
      .create({
        userId: otherUserId,
        text: isClient
          ? outcome.ptPayout
            ? // B32: the late cancel by the client still pays the trainer for the session. The amount is not known at
              // this point (releaseSessionMoney reports nothing back, and a holdback can make the first one 0), so no number.
              "Khách đã huỷ một buổi tập đã xác nhận. Buổi tập này vẫn được tính và bạn vẫn được thanh toán cho buổi tập."
            : "Khách đã huỷ một buổi tập."
          : outcome.clientCompensation
            ? ptFaultClientMessage("Huấn luyện viên đã huỷ buổi tập đã xác nhận của bạn.", readPtFaultMoney(cancelMoneyAnswer))
            : "Huấn luyện viên đã huỷ một buổi tập.",
        eventType: "SESSION_CANCELLED",
        entityType: "SESSION",
        entityId: sessionId,
        link: isClient ? "/pt/contracts" : "/client/booking",
      })
      .catch(() => {});

    return updated;
  },

  // ── Mark no-show ────────────────────────────────────────────────
  async markNoShow(
    sessionId: string,
    userId: string,
    noShowBy: "CLIENT" | "PT",
  ) {
    const session = await sessionRepository.findById(sessionId);
    if (!session) throw err("Không tìm thấy buổi tập", 404);

    // Only PT or admin can mark no-show
    if (session.ptUserId !== userId) {
      throw err("Chỉ huấn luyện viên mới đánh dấu vắng mặt được", 403);
    }
    await assertPtMayActOnContract(userId, session.contractId); // restricted mode
    await assertContractRunning(session.contractId); // L2: no PT-initiated no-show on an ended contract
    // Cũng tới được từ PT_NO_SHOW_REPORTED: respondToNoShowReport gọi thẳng vào hàm này khi PT đồng ý với báo cáo của client, thay vì cài lại cùng logic đền bù lần thứ hai.
    if (
      session.status !== SessionStatus.CONFIRMED &&
      session.status !== SessionStatus.PT_NO_SHOW_REPORTED
    ) {
      throw stateNotAllowed("Không thể đánh dấu vắng mặt cho buổi tập ở trạng thái hiện tại");
    }
    // P0 cluster B4: reportPtNoShow (the client-reports-PT-no-show direction) has always
    // gated on scheduledStartAt — this direction (PT reports the client, or admits their own
    // absence) never did, so a PT could mark a client no-show for a session that had not
    // happened yet. Same field, same cutoff, for consistency with that existing check.
    // Vòng 4 / Phase E1: + a grace window (NO_SHOW_GRACE_MINUTES) past that cutoff.
    if (session.scheduledStartAt.getTime() + NO_SHOW_GRACE_MS > Date.now()) {
      throw err(
        `Chưa thể báo vắng mặt — cần đợi ít nhất ${NO_SHOW_GRACE_MINUTES} phút sau giờ hẹn`,
        400,
      );
    }

    const isClientNoShow = noShowBy === "CLIENT";

    // PT tự nhận vắng mặt không phải khiếu nại ai: tất toán ngay thành NO_SHOW không tốn hạn mức. Tố CLIENT không tới thì TỐN của client một buổi, nên đi qua cùng cửa sổ xác nhận
    // như một buổi hoàn thành chứ không bị tính phí chỉ theo lời PT.
    //
    // Đi qua ma trận chung (session-outcome.ts): dòng 5 của ma trận luôn đền PT no-show bất kể báo trước, nên kết quả ở đây là cố định, nhưng nơi gọi vẫn phải đi qua CÙNG hàm với addException/cancelSession
    // thay vì tự đặt cứng các giá trị đó.
    if (!isClientNoShow) {
      const outcome = resolveSessionOutcome({ actor: "PT", event: "NO_SHOW" });

      // CAS trên trạng thái đã đọc, khoản đền và bộ đếm của nó là MỘT đoạn găng trên hợp đồng (xem cancelSession). Buổi bị gọi tắt / tất toán trong lúc đó không bao giờ bị ghi đè (409 SESSION_ALREADY_PROCESSED),
      // hợp đồng đã kết thúc thì bị từ chối (409 CONTRACT_ENDED), và ảnh chụp compensatedSessions của việc kết thúc được lấy trước khoản đền này hoặc sau nó, không bao giờ nửa chừng.
      //
      // Client được nợ giá trị một buổi bằng tiền mặt, tính ngược cho ba bên. compensateNoShowMoney không ném lỗi: buổi đã là NO_SHOW khi nó chạy và cổng trạng thái đó chặn mọi lần thử lại qua endpoint này,
      // nên ném lỗi chỉ che một khoản đền kẹt mãi. Nó ghi lại thất bại cho sweep tất toán thử lại (và việc kết thúc hợp đồng từ chối tất toán khi còn một bước chưa xong: SESSION_SETTLEMENT_PENDING).
      await withRunningContract(session.contractId, async (tx) => {
        const won = await sessionRepository.transitionStatus(
          sessionId,
          [session.status],
          outcome.sessionStatus,
          {
            sessionDeducted: outcome.clientQuotaEffect === "DEDUCT",
            ptNotes: "PT no-show",
            // Vòng 4 / Phase E2 — counts toward the client's right to terminate after 3.
            ptAtFault: true,
          },
          tx,
        );
        if (!won) await throwSessionRaceLost(session.contractId);
        // Ý ĐỊNH của khoản đền commit cùng trạng thái; lời gọi payment-service được thực hiện sau khi nhả khoá.
        if (outcome.clientCompensation) await recordNoShowIntent(tx, session.contractId, sessionId);
      });
      const moneyAnswer: unknown = outcome.clientCompensation
        ? await compensateNoShowMoney(session.contractId, sessionId)
        : undefined;
      const updated = await sessionRepository.findById(sessionId);
      closeRoomOf(session, "pt_no_show");
      if (outcome.clientCompensation) await contractService.checkAndCompleteContract(session.contractId);

      await notificationService
        .create({
          userId: session.clientUserId,
          text: ptFaultClientMessage("Huấn luyện viên vắng mặt.", readPtFaultMoney(moneyAnswer)),
          eventType: "SESSION_NO_SHOW_PT",
          entityType: "SESSION",
          entityId: sessionId,
          link: "/client/wallet",
        })
        .catch(() => {});

      return updated;
    }

    const deadline = new Date(Date.now() + AUTO_CONFIRM_MS);
    // Giống completeSession: một khiếu nại MỚI với client chỉ được tạo khi PT còn được hành động trên hợp đồng đang chạy, dưới khoá PT, từ trạng thái đã đọc.
    await withPtScheduleLock(session.ptUserId, session.contractId, async (tx) => {
      await assertPtMayActOnContract(userId, session.contractId, tx);
      await assertContractRunning(session.contractId, tx);
      const won = await sessionRepository.transitionStatus(
        sessionId,
        [session.status],
        SessionStatus.PENDING_CLIENT_CONFIRMATION,
        { ptNotes: "Client no-show", clientConfirmDeadline: deadline },
        tx,
      );
      if (!won) throw sessionAlreadyProcessedError("Buổi tập đã được xử lý");
    });
    const updated = await sessionRepository.findById(sessionId);
    closeRoomOf(session, "client_no_show_reported");

    await notificationService
      .create({
        userId: session.clientUserId,
        text: `PT báo bạn vắng mặt. Nếu không đúng, hãy khiếu nại trước ${deadline.toLocaleDateString("vi-VN")} — quá hạn buổi tập sẽ bị trừ.`,
        eventType: "SESSION_PENDING_CONFIRMATION",
        entityType: "SESSION",
        entityId: sessionId,
        link: "/client/booking",
      })
      .catch(() => {});

    return updated;
  },

  // ── Client báo PT không tới ──────
  // Trước đây chỉ PT gọi được markNoShow: client có PT thật sự không tới không có cách nào báo. Đặt buổi vào PT_NO_SHOW_REPORTED tới khi PT phản hồi; chưa tất toán gì
  // (hạn mức không đụng, không tiền nào di chuyển) cho tới lúc đó.
  async reportPtNoShow(sessionId: string, clientUserId: string, reason: string) {
    if (!reason?.trim()) throw err("Phải nêu lý do báo cáo", 400);

    const session = await sessionRepository.findById(sessionId);
    if (!session) throw err("Không tìm thấy buổi tập", 404);
    if (session.clientUserId !== clientUserId) throw err("Bạn không có quyền thực hiện thao tác này", 403);
    // The PT cannot answer a report while restricted, and nothing may be decided against them meanwhile.
    await assertContractAcceptsClientAction({ id: session.contractId, ptUserId: session.ptUserId }, "REPORT_PT_NO_SHOW");
    await assertContractRunning(session.contractId); // L2: an ended contract's leftover cannot start a no-show claim
    if (session.status !== SessionStatus.CONFIRMED) {
      throw stateNotAllowed("Không thể báo vắng mặt cho buổi tập ở trạng thái hiện tại");
    }
    // Vòng 4 / Phase E1: same grace window as markNoShow's mirror check — both directions.
    if (session.scheduledStartAt.getTime() + NO_SHOW_GRACE_MS > Date.now()) {
      throw err(
        `Chưa thể báo huấn luyện viên vắng mặt — cần đợi ít nhất ${NO_SHOW_GRACE_MINUTES} phút sau giờ hẹn`,
        400,
      );
    }

    // CAS này từng chạy KHÔNG có khoá hợp đồng, nên một việc kết thúc đã huỷ buổi (khi hợp đồng vẫn đọc là ACTIVE) làm nó thua với 409 SESSION_ALREADY_PROCESSED gây hiểu nhầm. Dưới khoá,
    // báo cáo hoặc đến trước việc kết thúc (khi đó nó GIỮ báo cáo) hoặc bị từ chối với CONTRACT_ENDED / CONTRACT_ENDING: luôn nói lý do báo cáo bị từ chối.
    await withRunningContract(session.contractId, async (tx) => {
      const reported = await sessionRepository.transitionStatus(
        sessionId,
        [SessionStatus.CONFIRMED],
        SessionStatus.PT_NO_SHOW_REPORTED,
        { disputeReason: reason.trim(), disputedAt: new Date() },
        tx,
      );
      if (!reported) await throwSessionRaceLost(session.contractId);
    });
    const updated = await sessionRepository.findById(sessionId);
    closeRoomOf(session, "pt_no_show_reported");

    await notificationService
      .create({
        userId: session.ptUserId,
        text: "Khách báo bạn vắng mặt buổi tập. Vui lòng phản hồi — xác nhận hoặc phản đối.",
        eventType: "SESSION_PT_NO_SHOW_REPORTED",
        entityType: "SESSION",
        entityId: sessionId,
        link: "/pt/schedule",
      })
      .catch(() => {});

    return updated;
  },

  // ── PT responds to a client's no-show report ──────────────────────────
  async respondToNoShowReport(
    sessionId: string,
    ptUserId: string,
    response: "AGREE" | "DENY",
    note?: string,
  ) {
    const session = await sessionRepository.findById(sessionId);
    if (!session) throw err("Không tìm thấy buổi tập", 404);
    if (session.ptUserId !== ptUserId) throw err("Bạn không có quyền thực hiện thao tác này", 403);
    await assertPtMayActOnContract(ptUserId, session.contractId); // restricted mode: the report waits until the PT may answer it
    await assertContractRunning(session.contractId); // L2: an ended contract's report is closed unadjudicated, not answered
    if (session.status !== SessionStatus.PT_NO_SHOW_REPORTED) {
      throw stateNotAllowed("Không thể phản hồi báo vắng mặt cho buổi tập ở trạng thái hiện tại");
    }

    if (response === "AGREE") {
      // PT chấp nhận lời của client: cùng kết quả với PT tự nhận no-show, dùng lại đúng logic đó (đền bù, thông báo) thay vì nhân đôi.
      return this.markNoShow(sessionId, ptUserId, "PT");
    }

    // DENY: chuyển lên admin. Dùng lại đúng trạng thái DISPUTED và luồng admin phán đã dựng cho đường tranh chấp xác nhận của client; màn admin không quan tâm luồng nào đưa buổi vào DISPUTED.
    await withRunningContract(session.contractId, async (tx) => {
      const denied = await sessionRepository.transitionStatus(
        sessionId,
        [SessionStatus.PT_NO_SHOW_REPORTED],
        SessionStatus.DISPUTED,
        {
          ptNotes: note?.trim() || "PT phản đối báo cáo vắng mặt của khách",
          // Giữ thời điểm client báo (do reportPtNoShow đặt) làm mốc đầu của tranh chấp, để tuổi SLA của admin đếm từ lúc client lần đầu nêu ra, không phải lúc PT phủ nhận.
          ...(session.disputedAt ? {} : { disputedAt: new Date() }),
          // Vòng 4 / Phase E4 — unambiguous here: the client's own claim was "PT no-showed"
          // (reportPtNoShow), and this is the PT contesting exactly that claim.
          disputeType: SessionDisputeType.PT_NO_SHOW_CLAIM,
        },
        tx,
      );
      if (!denied) await throwSessionRaceLost(session.contractId);
    });

    return sessionRepository.findById(sessionId);
  },

  // ── Client reviews a completed session ──────────────────────────
  async reviewSession(
    sessionId: string,
    clientUserId: string,
    rating: number,
    comment?: string,
  ) {
    if (rating < 1 || rating > 5)
      throw err("Điểm đánh giá phải từ 1 đến 5", 400);

    const session = await sessionRepository.findById(sessionId);
    if (!session) throw err("Không tìm thấy buổi tập", 404);
    if (session.clientUserId !== clientUserId) throw err("Bạn không có quyền thực hiện thao tác này", 403);
    assertNotSynthetic(await contractRepository.findById(session.contractId));
    if (session.status !== SessionStatus.COMPLETED) {
      throw err("Chỉ đánh giá được buổi tập đã hoàn thành", 400);
    }
    if (session.review) {
      throw err("Buổi tập này đã được đánh giá", 409);
    }

    return sessionRepository.createReview({
      sessionId,
      contractId: session.contractId,
      clientUserId,
      rating,
      comment,
    });
  },

  /** Chiều ngược của reviewSession: PT đánh giá thái độ của CLIENT trong một buổi đã hoàn thành, thay vì client đánh giá PT. */
  async reviewClient(
    sessionId: string,
    ptUserId: string,
    rating: number,
    comment?: string,
  ) {
    if (rating < 1 || rating > 5)
      throw err("Điểm đánh giá phải từ 1 đến 5", 400);

    const session = await sessionRepository.findById(sessionId);
    if (!session) throw err("Không tìm thấy buổi tập", 404);
    if (session.ptUserId !== ptUserId) throw err("Bạn không có quyền thực hiện thao tác này", 403);
    assertNotSynthetic(await contractRepository.findById(session.contractId));
    await assertPtMayActOnContract(ptUserId, session.contractId); // restricted mode
    if (session.status !== SessionStatus.COMPLETED) {
      throw err("Chỉ đánh giá được buổi tập đã hoàn thành", 400);
    }
    if (session.clientReview) {
      throw err("Buổi tập này đã được đánh giá", 409);
    }

    return sessionRepository.createClientReview({
      sessionId,
      contractId: session.contractId,
      ptUserId,
      rating,
      comment,
    });
  },

  // ── Get sessions for a contract ─────────────────────────────────
  async getContractSessions(contractId: string, userId: string) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) throw err("Không tìm thấy hợp đồng", 404);
    if (contract.clientUserId !== userId && contract.ptUserId !== userId) {
      throw err("Bạn không có quyền thực hiện thao tác này", 403);
    }
    // Buổi NO_SHOW (lỗi PT) cũng mang refundState / refundedAmount / refundPendingAmount: sổ cái thật sự đã trả cho client bao nhiêu (session-refund-state.ts). Best-effort: lỗi ở đây không bao giờ làm ẩn danh sách buổi.
    const sessions = await sessionRepository.findByContract(contractId);
    return attachRefundStates(sessions).catch((e: unknown) => {
      logger.warn(`[Booking] refund state of contract ${contractId} sessions unavailable: ${(e as Error).message}`);
      return sessions;
    });
  },

  // ── Get single session (used by chat-service to verify call permissions) ─
  async getSessionById(sessionId: string, userId: string) {
    const session = await sessionRepository.findById(sessionId);
    if (!session) throw err("Không tìm thấy buổi tập", 404);
    if (session.clientUserId !== userId && session.ptUserId !== userId) {
      throw err("Bạn không có quyền thực hiện thao tác này", 403);
    }
    return session;
  },

  // ── Generate join token for a coaching session call ─────────────
  async joinSession(sessionId: string, userId: string) {
    const session = await sessionRepository.findById(sessionId);
    if (!session) throw err("Không tìm thấy buổi tập", 404);

    const isParticipant =
      session.clientUserId === userId || session.ptUserId === userId;
    if (!isParticipant) throw err("Bạn không có quyền thực hiện thao tác này", 403);
    if (session.ptUserId === userId) await assertPtMayActOnContract(userId, session.contractId); // restricted mode: the PT does not teach
    await assertContractRunning(session.contractId); // L2: a room of an ended contract opens nothing (its joins feed the late / no-show sweep)

    if (session.status !== SessionStatus.CONFIRMED) {
      throw err("Buổi tập cần được xác nhận trước khi tham gia", 400);
    }
    if (session.sessionMode !== SessionMode.ONLINE) {
      throw err("Buổi tập này không phải buổi online nên không cần gọi video", 400);
    }

    // Cửa sổ phòng mở: mở sớm ROOM_OPEN_BEFORE_MINUTES, đóng cứng tại scheduledEndAt. Kiểm lại ở mỗi lần vào (không chỉ lần đầu) như mọi hành động có giới hạn thời gian khác trong file:
    // token cấp trước khi phòng mở, hoặc giữ quá giờ đóng, sẽ để một tab client cũ vượt cửa sổ.
    const now = Date.now();
    const opensAt = session.scheduledStartAt.getTime() - ROOM_OPEN_BEFORE_MS;
    const closesAt = session.scheduledEndAt.getTime();
    if (now < opensAt) {
      throw err(
        `Phòng học mở trước giờ hẹn ${ROOM_OPEN_BEFORE_MINUTES} phút — vui lòng quay lại sau`,
        400,
      );
    }
    if (now >= closesAt) {
      throw err("Phòng học đã đóng — buổi tập đã kết thúc", 400);
    }

    // Mốc có mặt lần đầu, bất biến sau khi đặt (xem doc comment của recordRoomJoin). Best-effort: lỗi ghi ở đây không được chặn việc vào phòng; sweep đóng phòng
    // coi buổi chưa có mốc nào theo hướng thận trọng là "không ai tới", nên mất một lần ghi là an toàn, chỉ kém thoáng với người đó.
    const isPt = session.ptUserId === userId;
    await sessionRepository
      .recordRoomJoin(sessionId, isPt ? "pt" : "client")
      .catch((e) =>
        logger.error({ error: "recordRoomJoin failed", sessionId, message: (e as Error).message }),
      );

    const otherUserId =
      session.ptUserId === userId ? session.clientUserId : session.ptUserId;

    const secret = process.env.INTERNAL_API_SECRET;
    if (!secret)
      throw err("Hệ thống đang cấu hình chưa đầy đủ. Vui lòng thử lại sau", 500);

    const payload = {
      sessionId,
      userId,
      otherUserId,
      purpose: "JOIN_COACHING_SESSION",
      // Open-room redesign: minted right when "Tham gia buổi học" is clicked, but actually
      // spent only after the preview screen (choosing mic/cam) — a deliberate pause, not
      // meant to be rushed. 10 minutes (the old ring-call flow's value, back when clicking
      // "join" and actually joining were nearly the same instant) was too tight for that
      // gap and expired mid-preview in practice. 45 minutes comfortably covers realistic
      // deliberation time while staying a short-lived, clearly-bounded credential.
      exp: Date.now() + 45 * 60 * 1000,
    };
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const sig = createHmac("sha256", secret)
      .update(encoded)
      .digest("base64url");
    const joinToken = `${encoded}.${sig}`;

    return {
      sessionId,
      otherUserId,
      joinToken,
      sessionMode: session.sessionMode,
      status: session.status,
      scheduledStartAt: session.scheduledStartAt,
      scheduledEndAt: session.scheduledEndAt,
      // Để UI phòng của frontend (đếm ngược, cảnh báo "đóng trong 5 phút") không phải tự tính lại hay cứng hoá các hằng số này.
      roomOpensAt: new Date(opensAt),
      roomClosesAt: session.scheduledEndAt,
      ptLateAfter: new Date(session.scheduledStartAt.getTime() + ROOM_LATE_GRACE_MS),
    };
  },

  // ── Get my upcoming sessions ────────────────────────────────────
  async getMyUpcoming(userId: string, as?: "pt" | "client") {
    const sessions = await sessionRepository.findUpcomingByUser(userId, as);
    if (sessions.length === 0) return sessions;

    // Collect the "other party" IDs for each session
    const otherIds = [
      ...new Set(
        sessions.map((s) =>
          s.ptUserId === userId ? s.clientUserId : s.ptUserId,
        ),
      ),
    ];
    const profiles = await profileRepository.findByUserIds(otherIds);
    const profileMap = new Map<string, any>(profiles.map((p) => [p.userId, p as any]));
    // NE-05: a user who skipped onboarding has no user-service UserProfile row (or one without a name) while the
    // name they registered with lives in auth-service - the card then fell back to the generic "Học viên". Same lookup
    // the contract lists use (enrichProfilesWithAuthNames); nothing is written back to the profile.
    for (const id of otherIds) {
      if (!profileMap.has(id)) profileMap.set(id, { userId: id, firstName: null, lastName: null, email: null });
    }
    await enrichProfilesWithAuthNames([...profileMap.values()]);
    await signOtherUserPhotosInMap(profileMap);

    return sessions.map((s) => {
      const otherId = s.ptUserId === userId ? s.clientUserId : s.ptUserId;
      const key = s.ptUserId === userId ? "clientProfile" : "ptProfile";
      const other = profileMap.get(otherId) ?? null;
      if (key !== "clientProfile") return { ...s, [key]: other };
      // Riêng tư: PT làm việc với tên, avatar và mục tiêu của client, không bao giờ thấy email liên hệ (cùng cách định dạng với GET /contracts/pt), cả trên profile lẫn trên dòng hợp đồng đi kèm (địa chỉ ký cũ client đã khai trên các dòng cũ).
      const contract = (s as { contract?: Record<string, unknown> | null }).contract;
      const ptSafeContract = contract && typeof contract === "object" ? (({ clientSignerEmail: _drop, ...rest }) => rest)(contract) : contract;
      return { ...s, ...(contract !== undefined ? { contract: ptSafeContract } : {}), [key]: toPtVisibleClientProfile(other) };
    });
  },

  // ── Session Rescheduling ────────────────────────────────────────

  async requestReschedule(
    sessionId: string,
    userId: string,
    data: {
      proposedStartAt: string;
      // Chỉ giữ trên kiểu input để client cũ vẫn gửi nó không bị lỗi validation; giờ kết thúc thật luôn do server tính bên dưới, không bao giờ đọc từ đây.
      proposedEndAt?: string;
      reason: string;
    }
  ) {
    const session = await sessionRepository.findById(sessionId);
    if (!session) throw err("Không tìm thấy buổi tập", 404);

    const isClient = session.clientUserId === userId;
    const isPT = session.ptUserId === userId;
    if (!isClient && !isPT) throw err("Bạn không có quyền thực hiện thao tác này", 403);
    // No reschedule into (or out of) a suspension, from either side.
    if (isPT) await assertPtMayActOnContract(userId, session.contractId);
    else await assertContractAcceptsClientAction({ id: session.contractId, ptUserId: session.ptUserId }, "RESCHEDULE");

    // VĐ4: only a CONFIRMED session. A REQUESTED one has not been agreed yet — there is
    // nothing to move, and the PT can simply confirm it at a different time.
    if (session.status !== SessionStatus.CONFIRMED) {
      throw codedError("Chỉ buổi tập đã được xác nhận mới được dời lịch", 400, "RESCHEDULE_REQUIRES_CONFIRMED");
    }

    const now = new Date();
    if (session.scheduledStartAt.getTime() <= now.getTime()) {
      throw err("Không thể dời lịch sau khi buổi tập đã bắt đầu", 400);
    }
    const timeUntilStart = session.scheduledStartAt.getTime() - now.getTime();
    if (timeUntilStart < RESCHEDULE_ORIGINAL_CUTOFF_MS) {
      throw err("Không thể dời lịch trong vòng 12 giờ trước buổi tập", 400);
    }

    if (!data.reason || !data.reason.trim()) {
      throw err("Phải nêu lý do dời lịch", 400);
    }
    if (data.reason.length > 500) {
      throw err("Lý do dời lịch tối đa 500 ký tự", 400);
    }

    // Mỗi buổi chỉ một yêu cầu đang mở. Nếu không thì cả hai bên có thể cùng có đề xuất đang bay, và đề xuất được chấp nhận sau lặng lẽ ghi đè đề xuất đầu.
    const open = await sessionRepository.findOpenRescheduleRequest(sessionId);
    if (open) {
      throw err("Buổi tập này đang có một yêu cầu dời lịch chờ phản hồi", 409);
    }

    // Tối đa hai lần dời mỗi buổi, tính cả hai phía. Quá đó thì cách thẳng thắn là huỷ thay vì cứ đẩy lịch đi.
    const usedMoves = await sessionRepository.countAcceptedReschedules(sessionId);
    if (usedMoves >= 2) {
      throw err("Buổi tập này đã dời 2 lần — chỉ còn cách huỷ", 409);
    }

    const proposedStart = new Date(data.proposedStartAt);
    if (isNaN(proposedStart.getTime())) {
      throw err("Thời gian đề xuất không hợp lệ", 400);
    }
    if (proposedStart <= now) {
      throw err("Thời gian đề xuất phải ở tương lai", 400);
    }
    // N13C-03: proposing the exact current start is a no-op that would still lock out other requests.
    if (proposedStart.getTime() === session.scheduledStartAt.getTime()) {
      throw codedError("Giờ đề xuất trùng với giờ hiện tại của buổi tập, hãy chọn một giờ khác", 400, "RESCHEDULE_SAME_TIME");
    }

    // Thời lượng CHỈ lấy từ snapshot đã đóng băng của hợp đồng, không bao giờ từ body request: cùng kỷ luật bookSession đã theo. Caller gọi thẳng API từng đề xuất được buổi 180 phút cho gói bán 60 phút chỉ bằng cách đặt proposedEndAt khác.
    const contract = await contractRepository.findById(session.contractId);
    if (!contract) throw err("Không tìm thấy hợp đồng", 404);
    const durationMin = contract.sessionDurationMinutes ?? 60;
    const proposedEnd = new Date(proposedStart.getTime() + durationMin * 60 * 1000);

    // B27: a move obeys the same lead time as a booking and must stay inside the contract's validity.
    assertBookingLeadTime(
      proposedStart,
      now.getTime(),
      "Thời gian dời lịch phải cách hiện tại ít nhất 24 giờ",
      RESCHEDULE_LEAD_TIME_TOO_SHORT,
    );
    assertWithinContractValidity(
      contract,
      proposedStart,
      "Không thể dời buổi tập sang ngày nằm ngoài thời hạn hợp đồng",
      SESSION_OUTSIDE_CONTRACT_VALIDITY,
    );

    // Slot đề xuất phải qua CÙNG các kiểm tra mà một lần đặt mới phải qua. Bỏ qua điều này là lỗ hổng thật: một lần dời có thể đặt trainer ở hai nơi cùng lúc, hoặc ngoài giờ họ đã công bố, không báo lỗi gì.
    await assertSlotBookable(
      session.ptUserId,
      proposedStart,
      proposedEnd,
      sessionId,
    );
    // Ngày mới cũng phải được gói thành viên gym của client bao phủ (đang hiệu lực hoặc gia hạn đang xếp hàng).
    await assertGymMembershipCoversSession(contract, proposedStart, session.sessionMode);
    // ...and the client must be free then too (re-checked under lock on accept).
    await assertClientSlotFree(session.clientUserId, proposedStart, proposedEnd, isClient ? "CLIENT" : "PT", sessionId);
    // ...và không bên nào bận ở vai trò KHÁC lúc đó (kiểm lại dưới khoá khi chấp nhận).
    await assertNoCrossRoleConflict({
      ptUserId: session.ptUserId,
      clientUserId: session.clientUserId,
      startAt: proposedStart,
      endAt: proposedEnd,
      actor: isClient ? "CLIENT" : "PT",
      excludeSessionId: sessionId,
    });
    // Giới hạn theo ngày ở ngày đích (cùng 409 CLIENT_DAILY_SESSION_LIMIT như đặt lịch; buổi đang dời không được tính).
    await assertClientDailyCap(session.clientUserId, proposedStart, undefined, sessionId);

    const request = await sessionRepository.createRescheduleRequest({
      sessionId,
      requestedBy: isClient ? "CLIENT" : "PT",
      originalStartAt: session.scheduledStartAt,
      originalEndAt: session.scheduledEndAt,
      proposedStartAt: proposedStart,
      proposedEndAt: proposedEnd,
      reason: data.reason,
      status: "PENDING",
    });

    // Buổi cố ý giữ nguyên CONFIRMED. Đề xuất là một lời mời, không phải một thay đổi: tới khi bên kia chấp nhận, lịch đặt gốc vẫn là thứ hai bên nợ nhau, và giờ cũ vẫn là giờ phải tới.
    //
    // Code trước ép "RESCHEDULE_PENDING" sang SessionStatus kèm một comment hy vọng giá trị đó tồn tại. Nó không tồn tại, nên mọi đề xuất hợp lệ chết bằng 500 ở lần cập nhật trạng thái, sau khi dòng yêu cầu
    // đã được ghi; vì vậy quy tắc "chỉ một yêu cầu đang mở" trông như chạy trong khi mọi thứ khác không.

    await auditService.record({
      actorUserId: userId,
      action: "SESSION_RESCHEDULE_REQUESTED",
      entityType: AuditEntityType.SESSION,
      entityId: sessionId,
      metadata: {
        requestId: request.id,
        requestedBy: isClient ? "CLIENT" : "PT",
        originalStartAt: session.scheduledStartAt.toISOString(),
        proposedStartAt: proposedStart.toISOString(),
        proposedEndAt: proposedEnd.toISOString(),
        reason: data.reason,
        movesUsed: usedMoves,
      },
    });

    const targetUserId = isClient ? session.ptUserId : session.clientUserId;
    notificationService.create({
      userId: targetUserId,
      text: `Có yêu cầu dời lịch buổi tập sang ${formatViDateTime(proposedStart)}`,
      // "SESSION_UPDATE" không phải một NotificationEventType nên Prisma từ chối mọi thông báo này và .catch nuốt lỗi: bên kia không bao giờ được báo có đề xuất. Enum vẫn luôn có đúng giá trị.
      eventType: "SESSION_RESCHEDULE_REQUESTED",
      entityType: "SESSION",
      entityId: sessionId
    }).catch((err: unknown) =>
      logger.error({ error: "booking.service reschedule-request notification failed", sessionId, message: (err as Error)?.message }),
    );

    return request;
  },

  /**
   * Người yêu cầu tự rút đề xuất của mình. Chỉ họ làm được, và chỉ khi nó còn mở: khi bên kia đã trả lời thì câu trả lời có hiệu lực.
   */
  async cancelRescheduleRequest(requestId: string, userId: string) {
    const request = await sessionRepository.findRescheduleRequestById(requestId);
    if (!request) throw err("Không tìm thấy yêu cầu dời lịch", 404);
    if (request.status !== "PENDING") {
      throw err("Yêu cầu đã được xử lý, không thể rút lại", 409);
    }

    const session = request.session;
    const requesterId =
      request.requestedBy === "CLIENT" ? session.clientUserId : session.ptUserId;
    if (requesterId !== userId) {
      throw err("Chỉ người gửi mới được rút lại yêu cầu", 403);
    }

    const withdrawn = await sessionRepository.updateRescheduleRequestStatus(
      requestId,
      "CANCELLED",
    );

    await auditService.record({
      actorUserId: userId,
      action: "SESSION_RESCHEDULE_WITHDRAWN",
      entityType: AuditEntityType.SESSION,
      entityId: request.sessionId,
      metadata: {
        requestId,
        requestedBy: request.requestedBy,
        proposedStartAt: request.proposedStartAt.toISOString(),
      },
    });

    return withdrawn;
  },

  /**
   * Mọi đề xuất từng có trên một buổi, mới nhất trước. Tồn tại để xử lý tranh chấp: "ai dời cái này, khi nào, vì sao" phải trả lời được sau sự việc.
   */
  async getRescheduleHistory(sessionId: string, userId: string) {
    const session = await sessionRepository.findById(sessionId);
    if (!session) throw err("Không tìm thấy buổi tập", 404);
    if (session.clientUserId !== userId && session.ptUserId !== userId) {
      throw err("Bạn không có quyền thực hiện thao tác này", 403);
    }
    return sessionRepository.findRescheduleRequestsBySession(sessionId);
  },

  async respondToReschedule(
    requestId: string,
    userId: string,
    action: "ACCEPT" | "REJECT",
    responseNote?: string
  ) {
    // N13C-05: only the two real answers are accepted; anything else used to fall through to REJECT.
    if (action !== "ACCEPT" && action !== "REJECT") {
      throw codedError("Hành động phản hồi không hợp lệ (chỉ chấp nhận hoặc từ chối)", 400, "INVALID_RESCHEDULE_ACTION");
    }
    const request = await sessionRepository.findRescheduleRequestById(requestId);
    if (!request) throw err("Không tìm thấy yêu cầu đổi lịch", 404);
    if (request.status !== "PENDING") {
      throw err("Yêu cầu này đã được xử lý", 400);
    }

    const session = request.session;
    const isClient = session.clientUserId === userId;
    const isPT = session.ptUserId === userId;

    if (!isClient && !isPT) throw err("Bạn không có quyền thực hiện thao tác này", 403);
    
    // No answering a reschedule proposal into (or out of) a suspension, from either side.
    if (isPT) await assertPtMayActOnContract(userId, session.contractId);
    else await assertContractAcceptsClientAction({ id: session.contractId, ptUserId: session.ptUserId }, "RESCHEDULE");

    const expectedResponder = request.requestedBy === "CLIENT" ? "PT" : "CLIENT";
    const actualResponder = isClient ? "CLIENT" : "PT";
    if (actualResponder !== expectedResponder) {
      throw err("Bạn không thể phản hồi yêu cầu dời lịch do chính mình gửi", 403);
    }

    if (action === "ACCEPT") {
      // requestReschedule đã kiểm SLOT còn trống lúc đề xuất, nhưng khoảng hở kiểm-rồi-ghi là CHÍNH cuộc đua B2 đã đóng cho việc đặt lịch: hai lần chấp nhận đồng thời (hoặc một lần chấp nhận đua với một lần đặt mới)
      // có thể cùng qua kiểm xung đột trước khi cái nào commit. Chạy trong cùng advisory lock theo PT mà bookSession dùng: kiểm lại xung đột và cả hai lần ghi bên dưới là một khối nguyên tử,
      // không phải ba câu lệnh riêng mà một lời gọi đồng thời có thể chen vào.
      // Gói thành viên ở ngày đề xuất được hỏi lại lúc chấp nhận (ngoài khoá: đó là lời gọi gym-service, và bị từ chối thì không đổi gì).
      const membershipContract = await contractRepository.findById(session.contractId);
      if (membershipContract) await assertGymMembershipCoversSession(membershipContract, request.proposedStartAt, session.sessionMode);
      await withPtScheduleLock(session.ptUserId, null, async (tx) => {
        // Both participants' user-schedule locks first (sorted) - see sessionRepository.lockUserSchedules.
        await sessionRepository.lockUserSchedules(tx, [session.ptUserId, session.clientUserId]);
        // Thời gian đã trôi qua kể từ lúc đề xuất: báo trước 24 giờ và thời hạn hợp đồng được kiểm lại tại lúc chấp nhận, trên hợp đồng như hiện nay.
        assertBookingLeadTime(
          request.proposedStartAt,
          Date.now(),
          "Giờ đề xuất đã quá gần (dưới 24 giờ) nên không thể chấp nhận. Hãy gửi một yêu cầu dời lịch mới.",
          RESCHEDULE_LEAD_TIME_TOO_SHORT,
        );
        const liveContract = await contractRepository.findById(session.contractId, tx);
        if (!liveContract) throw err("Không tìm thấy hợp đồng", 404);
        assertWithinContractValidity(
          liveContract,
          request.proposedStartAt,
          "Giờ đề xuất nằm ngoài thời hạn hợp đồng nên không thể chấp nhận",
          SESSION_OUTSIDE_CONTRACT_VALIDITY,
        );
        await assertSlotBookable(
          session.ptUserId,
          request.proposedStartAt,
          request.proposedEndAt,
          session.id,
          tx,
        );
        await assertClientSlotFree(
          session.clientUserId,
          request.proposedStartAt,
          request.proposedEndAt,
          isClient ? "CLIENT" : "PT",
          session.id,
          tx,
        );
        await assertNoCrossRoleConflict({
          ptUserId: session.ptUserId,
          clientUserId: session.clientUserId,
          startAt: request.proposedStartAt,
          endAt: request.proposedEndAt,
          actor: isClient ? "CLIENT" : "PT",
          excludeSessionId: session.id,
          tx,
        });
        // Giới hạn theo ngày kiểm lại lúc chấp nhận dưới khoá client: một lần đặt kể từ lúc đề xuất có thể đã làm đầy ngày.
        await assertClientDailyCap(session.clientUserId, request.proposedStartAt, tx, session.id);

        await sessionRepository.updateRescheduleRequestStatus(
          requestId,
          "ACCEPTED",
          responseNote,
          tx,
        );
        await sessionRepository.updateStatus(
          session.id,
          SessionStatus.CONFIRMED,
          {
            scheduledStartAt: request.proposedStartAt,
            scheduledEndAt: request.proposedEndAt,
          },
          tx,
        );
      });
      // The room that may already have opened belonged to the OLD time slot.
      closeRoomOf(session, "session_rescheduled");
    } else {
      await sessionRepository.updateRescheduleRequestStatus(
        requestId,
        "REJECTED",
        responseNote
      );
      await sessionRepository.updateStatus(
        session.id,
        SessionStatus.CONFIRMED
      );
    }

    // Việc giờ buổi đổi là dữ kiện bị tranh chấp nhiều nhất trong luồng này ("tôi không được báo là đã dời"): trả lời ở đây, kèm ai chấp nhận và giờ trước đó là gì.
    await auditService.record({
      actorUserId: userId,
      action:
        action === "ACCEPT"
          ? "SESSION_RESCHEDULE_ACCEPTED"
          : "SESSION_RESCHEDULE_REJECTED",
      entityType: AuditEntityType.SESSION,
      entityId: session.id,
      metadata: {
        requestId,
        requestedBy: request.requestedBy,
        respondedBy: isClient ? "CLIENT" : "PT",
        originalStartAt: request.originalStartAt.toISOString(),
        proposedStartAt: request.proposedStartAt.toISOString(),
        // Khi từ chối, buổi giữ nguyên giờ gốc; nói rõ ra thay vì để người đọc tự suy từ tên hành động.
        effectiveStartAt:
          action === "ACCEPT"
            ? request.proposedStartAt.toISOString()
            : session.scheduledStartAt.toISOString(),
        responseNote: responseNote ?? null,
      },
    });

    const requesterUserId = request.requestedBy === "CLIENT" ? session.clientUserId : session.ptUserId;
      notificationService.create({
        userId: requesterUserId,
        // The wording used to say "đã được xác nhận" on both branches, so a rejected
        // request told the requester their session had moved. It had not.
        text:
          action === "ACCEPT"
            ? `Yêu cầu dời lịch đã được chấp nhận. Giờ mới: ${formatViDateTime(request.proposedStartAt)}`
            : `Yêu cầu dời lịch đã bị từ chối. Buổi tập giữ nguyên giờ cũ.`,
        // Cùng giá trị enum sai như phía yêu cầu: câu trả lời không bao giờ tới người đã đề xuất. Loại sự kiện phải khớp nhánh, nếu không chấp nhận và từ chối trông giống hệt nhau với mọi thứ lọc theo nó.
        eventType:
          action === "ACCEPT"
            ? "SESSION_RESCHEDULE_ACCEPTED"
            : "SESSION_RESCHEDULE_REJECTED",
        entityType: "SESSION",
        entityId: request.sessionId
      }).catch((err: unknown) =>
        logger.error({ error: "booking.service reschedule-response notification failed", requestId, message: (err as Error)?.message }),
      );

    return sessionRepository.findRescheduleRequestById(requestId);
  },
};
