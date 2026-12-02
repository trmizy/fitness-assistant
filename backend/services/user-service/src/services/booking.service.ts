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
 * An online session that is no longer CONFIRMED has no room any more — end the call row its
 * room may have left behind (see open-room-call.service.ts for what happens when nobody does).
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

/** BR-30: booking and rescheduling share BOOKING_LEAD_TIME_MS. */
/** A reschedule may not be requested this close to the ORIGINAL start (unchanged rule). */
const RESCHEDULE_ORIGINAL_CUTOFF_MS = 12 * 60 * 60 * 1000;

export const RESCHEDULE_LEAD_TIME_TOO_SHORT = "RESCHEDULE_LEAD_TIME_TOO_SHORT";
export const SESSION_OUTSIDE_CONTRACT_VALIDITY = "SESSION_OUTSIDE_CONTRACT_VALIDITY";

/** BR-30: throws unless the session starts at least the booking lead time from now. The one validator booking and rescheduling both call. */
function assertBookingLeadTime(startAt: Date, now: number, message: string, code?: string): void {
  if (startAt.getTime() - now < BOOKING_LEAD_TIME_MS) {
    throw code ? codedError(message, 400, code) : err(message, 400);
  }
}

/**
 * The session must start inside the contract's validity window: not after its end date (and not before its
 * start date, when it has one). Booking checks the end date; rescheduling must too, or a move could push a
 * paid session past the day the contract expires.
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
 * D45 / L2 - the contract the session belongs to has ended (completed, expired, cancelled, ...). A PT's (or
 * the sweeps') money-triggering session actions - cancelling late, admitting/claiming a no-show, answering a
 * no-show report, reporting a session delivered, joining a room (which feeds the late/no-show sweep) - are
 * refused there, so a session left behind on an ended contract can never trigger a compensation or a payout
 * a second time. (The ending itself calls such sessions off, see contract-session-closure.ts; this is the
 * guard for legacy leftovers and for the instant between the ending's read and its write.)
 */
export { CONTRACT_ENDED, CONTRACT_ENDING };
/** The session is not in a state this action works from (another request, a sweep or the contract's ending already moved it): 400 + a machine-readable code, never a bare string. */
function stateNotAllowed(message: string) {
  return codedError(message, 400, SESSION_STATE_NOT_ALLOWED);
}
async function assertContractRunning(contractId: string, db?: Prisma.TransactionClient): Promise<void> {
  const contract = await contractRepository.findById(contractId, db);
  if (!contract) throw err("Không tìm thấy hợp đồng", 404);
  if (contract.status !== ContractStatus.ACTIVE) throw contractEndedError();
  // D59: the ending was accepted but its money is not confirmed yet - nothing that creates or changes an obligation runs.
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

// ── Open-room online sessions ("meeting room", not a 1:1 ring call) ─────────────
// Room opens before the scheduled start so neither side has to hit the exact second, and
// closes hard at scheduledEndAt (== scheduledStartAt + the contract's own session duration) —
// no grace tail on the close, a session mid-sentence is cut exactly like a real Meet/Teams
// call would be. ROOM_LATE_GRACE_MS deliberately reuses NO_SHOW_GRACE_MINUTES (same 15
// minutes, same tunable) rather than a second constant — "how long is a reasonable grace
// window past the start time" is one policy question, not two independent numbers to keep in
// sync by hand.
export const ROOM_OPEN_BEFORE_MINUTES = Number(
  process.env.ROOM_OPEN_BEFORE_MINUTES ?? "15",
);
const ROOM_OPEN_BEFORE_MS = ROOM_OPEN_BEFORE_MINUTES * 60 * 1000;
const ROOM_LATE_GRACE_MS = NO_SHOW_GRACE_MS;

/** What a delivery claim moves the session from / to (always to COMPLETED) - see sessionRepository.claimDelivery. */
export interface DeliveryTransition {
  from: SessionStatus[];
  extra?: Record<string, unknown>;
}

/** Collaborators of {@link deductQuotaOnce}, injectable so the once-only rule is testable. */
export interface QuotaDeps {
  /**
   * The compare-and-set on the session. The real one (sessionRepository.claimDelivery) runs on the contract-locked
   * transaction `tx`, moves the status when a transition is given and says whether the contract had already ended
   * (`endedAtClaim`: the value is one the ending HELD). A plain boolean is the legacy shape.
   */
  claimDeduction: (
    sessionId: string,
    contractId: string,
    tx?: Prisma.TransactionClient,
    transition?: DeliveryTransition,
  ) => Promise<boolean | { claimed: boolean; endedAtClaim: boolean }>;
  /** `tx` = the decision's contract-locked transaction: the count commits or rolls back TOGETHER with the claim. */
  incrementSession: (contractId: string, tx?: Prisma.TransactionClient) => Promise<unknown>;
  /**
   * Records the money step's INTENT row inside the decision's transaction (Phase 0 / D58), so "this session was delivered"
   * and "its release is owed" are one fact. Absent (unit tests with fake deps): nothing is recorded; the money step below
   * records it itself.
   */
  recordMoneyIntent?: (tx: Prisma.TransactionClient, contractId: string, sessionId: string, endedAtClaim?: boolean, caseDecisionId?: string) => Promise<void>;
  checkAndCompleteContract: (contractId: string) => Promise<unknown>;
  /** Runs AFTER the decision committed, with no lock and no transaction around it (it calls payment-service). */
  releaseMoney: (contractId: string, sessionId: string, endedAtClaim?: boolean) => Promise<void>;
  /**
   * Runs the DECISION (claim + counter + intent) as ONE short transaction under the contract lock, so an ending that is in
   * flight snapshots {used sessions, already released, awaiting / disputed} either wholly before or wholly after it, and a
   * contract whose ending is recorded refuses it (409 CONTRACT_ENDING). Without it (unit tests) the steps simply run in sequence.
   */
  exclusive?: <T>(contractId: string, fn: (tx?: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
}

/**
 * Dispute Case slice 2: what the CaseDecision executor adds to the delivery claim. Absent (every other caller): nothing changes.
 *  - beforeClaim: runs INSIDE the contract-locked decision transaction, after the "ending?" check and BEFORE the compare-and-set (B-1 guard).
 *  - caseDecisionId: written into the intent's request_snapshot (the session row gets it through the transition's `extra`).
 *  - afterDecisionCommitted: TEST SEAM, awaited between the committed decision and its money step.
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
  // On a contract that has ENDED (any reason), a delivered session settles against the value payment-service HELD
  // for it; on a running contract this is the ordinary release.
  releaseMoney: (contractId, sessionId, endedAtClaim) => releaseOrResolveSessionMoney(contractId, sessionId, endedAtClaim),
  exclusive: (contractId, fn) => withContractLock(contractId, (tx) => fn(tx)),
};

/**
 * Consumes exactly one session of the contract's quota, once and only once, and pays out that
 * session's share of the money.
 *
 * `claimDeduction` is a guarded update on `sessionDeducted` (false → true) - and, given a `transition`, on the
 * session's STATUS too - that reports whether it actually claimed the row; the contract counter is incremented ONLY
 * then. Two concurrent confirms, a retry, or a manual confirm racing the auto-confirm sweep or an admin ruling
 * therefore still cost the client a single session, and a session that was cancelled / disputed / settled meanwhile
 * is never overwritten (F3).
 *
 * The money release hangs off the same claim, in the same contract-locked step. Quota and payout are two views of one
 * fact — "this session was delivered" — so gating both on the single compare-and-swap is what stops a retry from
 * paying the PT twice for one session, and what orders the release against a contract ending concurrently.
 * (The completion check runs AFTER the step: it may itself end the contract, which takes the same lock.)
 *
 * Returns true when this call is the one that consumed the quota.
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
  // THE DECISION: claim + counter + money intent commit together, in one short transaction, and the lock is released
  // BEFORE payment-service is called (a crash after this leaves a durable intent that is repeated with the same key;
  // a crash before it leaves nothing - the claim, the count and the intent roll back together).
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
  // The money step (idempotent on the intent's key; a failure is recorded on the row and retried, never lost).
  await deps.releaseMoney(contractId, sessionId, endedAtClaim);
  // After the lock: completing the contract takes it.
  await deps.checkAndCompleteContract(contractId);
  return true;
}

/** 409 - the client already has a REQUESTED/CONFIRMED session (with any PT) overlapping the slot. */
export const CLIENT_SCHEDULE_CONFLICT = "CLIENT_SCHEDULE_CONFLICT";

/**
 * The client-side half of the slot rule: a client cannot be in two sessions at once, even with two different PTs.
 * When `tx` is passed (always inside withPtScheduleLock) the client's own schedule lock is taken first, so two
 * concurrent bookings with two different PTs - which hold two different PT locks - still serialise here.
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

/** 409 - the SAME person already has a live session in their OTHER role (a PT who also trains as a client, or a
 *  client who is also a PT) overlapping the slot. Same-role overlaps keep their own answers (CLIENT_SCHEDULE_CONFLICT / plain 409). */
export const SCHEDULE_CONFLICT_OTHER_ROLE = "SCHEDULE_CONFLICT_OTHER_ROLE";

type CrossRoleParty = "PT" | "CLIENT";

/**
 * Which participant of a PT<->client session is already busy in their OTHER role over [startAt, endAt), or null.
 *  - the PT is busy when they are the CLIENT of someone else's session (findClientConflict on the PT's id);
 *  - the client is busy when they are the PT of someone else's session (findConflict on the client's id).
 * Same live statuses / overlap rule as the same-role checks (REQUESTED + CONFIRMED, touching ends do not overlap);
 * `statuses` narrows it for the confirm path, which (BR-31) only counts CONFIRMED. `excludeSessionId` is the session
 * being moved. When `tx` is given, BOTH users' `user-schedule` locks are taken first, in sorted id order.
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

/** Throws 409 SCHEDULE_CONFLICT_OTHER_ROLE when either participant is busy in their other role (see findCrossRoleBusyParty). */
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
 * Daily cap (session-booking-rules.ts): the client may hold at most MAX_CLIENT_SESSIONS_PER_DAY live sessions
 * (REQUESTED counts like CONFIRMED) starting on the same local day, over all their PTs. Must run inside the booking
 * transaction: the client's schedule lock is taken here (re-entrant if assertClientSlotFree already took it) so two
 * concurrent bookings - even with two different PTs, which hold two different PT locks - count one after the other.
 * Rescheduling applies the same cap to the target day (owner rule 19/11/2026): `excludeSessionId` is the session being moved,
 * which never counts against its own target day. Without `tx` (the request-time check) nothing is locked; the accept-time
 * check runs under the lock and is the authoritative one.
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
 * Everything about a booking that does not depend on a particular slot: contract ownership / state / session mode.
 * Shared by bookSession and bookSessionsBatch so the two cannot drift. Returns the contract; `data.sessionMode` is
 * filled from the contract when the caller left it out (BR-28).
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

  // A restricted PT (temporarily suspended, or banned) takes no new sessions: the contract stays
  // ACTIVE but is PAUSED_BY_ADMIN. Machine-readable refusal; re-checked under the PT's lock below.
  // Also refused while THIS contract has its own restriction (scope CONTRACT): other contracts of the PT are unaffected.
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
 * The per-slot checks of a booking that need no lock (static / slow-changing data): the slot is in the future, at
 * least 24 h away, inside the contract's validity, inside the PT's published hours and not on a blocked day.
 * Throws on the first failure. `ptAvailability` is the PT's weekly rows, read once by the caller.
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

  // Check PT availability. Money-flow plan 3.5: a PT who never published a weekly schedule
  // used to be treated as bookable at ANY hour ("no published hours = no constraint") — the
  // exact opposite of what an empty schedule should mean. Inverted: no published hours now
  // blocks booking entirely, with a clear message telling the client why.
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

  // Owner rule 19/11/2026: a session at a gym branch needs the client's membership (active or queued renewal) on that date.
  if (contract.gymId && contract.clientUserId) {
    await assertGymMembershipCoversSession({ gymId: contract.gymId, clientUserId: contract.clientUserId }, startAt, sessionMode);
  }
}

/**
 * The slot rules a booking must satisfy: inside the trainer's published hours, not on a
 * blocked date, and not overlapping another session.
 *
 * Extracted so rescheduling enforces exactly what booking does. Two copies of these checks
 * would drift, and the drift would show up as a double-booked trainer.
 */
async function assertSlotBookable(
  ptUserId: string,
  startAt: Date,
  endAt: Date,
  excludeSessionId?: string,
  db?: Prisma.TransactionClient,
): Promise<void> {
  // P0 cluster H2: db (when passed) threads through ONLY to the conflict check — the one
  // part of this function that needs to run on the SAME connection currently holding the
  // per-PT advisory lock, so its result is atomic with the write that follows it. The
  // availability/exception reads below are read-only, slow-changing data — no correctness
  // reason to route them through the transaction too.
  const conflict = await sessionRepository.findConflict(
    ptUserId,
    startAt,
    endAt,
    excludeSessionId,
    undefined,
    db,
  );
  if (conflict) throw err("Khung giờ này trùng với một buổi tập khác", 409);

  // Money-flow plan 3.5: same inversion as bookSession — no published hours now blocks
  // rather than allowing anything, so a reschedule cannot land a PT in a slot outside what
  // they have (or have not) published either.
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
 * P0 cluster B5: a DISPUTED session can arrive here from either direction —
 * disputeSession (client disputes what the PT reported as delivered) or
 * respondToNoShowReport's DENY branch (PT denies a client's no-show report). The first
 * direction only ever needed COMPLETED/CANCELLED. The second needed a third outcome:
 * confirming the client was right settles exactly like markNoShow's PT-self-admit branch
 * (cash compensation, quota untouched) — CANCELLED alone left the client uncompensated for
 * a PT absence an admin had just confirmed really happened, the same session's value a
 * self-admitted no-show always pays out simply vanishing depending on which path got there.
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

  // F2 / D45-L3 + F3: a disputed session of a contract that has ENDED (for any reason) is one whose value
  // payment-service HELD at the ending; this ruling settles that held value (DELIVERED / NOT_DELIVERED) instead of
  // the ordinary quota / no-show-compensation steps. The ruling is claimed with ONE compare-and-swap from DISPUTED
  // (two admins cannot rule it two ways, and nothing else - a confirm, a cancel - can overwrite it), and the "has the
  // contract ended?" fact is read in that same step under the contract lock, so it is ordered against an ending in
  // flight. Phase 0 / D58: the ruling (the status CAS) and the INTENT of its money step commit together in that one
  // short transaction; the money step itself runs after the lock is released, idempotent on the intent's key. A contract
  // whose ending is recorded but unconfirmed refuses the ruling (409 CONTRACT_ENDING, D59).
  const claimRuling = async (
    next: SessionStatus,
    extra: Record<string, unknown>,
    intent: (tx: Prisma.TransactionClient, endedAtClaim: boolean) => Promise<void>,
    money: (endedAtClaim: boolean) => Promise<void>,
  ) => {
    const endedAtClaim = await withContractLock(session.contractId, async (tx) => {
      await assertNotEnding(session.contractId, tx);
      // Dispute Case slice 2: the CaseDecision + D77 (B-1) guard, under THIS lock and BEFORE the compare-and-set below. No ctx = the old exit: nothing here.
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
          // The PT did not turn up: the value held for this session goes back to the client. No separate
          // no-show compensation (that would pay the same session twice) and no completion check (the
          // contract already ended).
          await resolveUnresolvedSessionMoney(session.contractId, sessionId, "NOT_DELIVERED");
        } else {
          // Same settlement markNoShow's PT-self-admit branch uses — cash compensation, charged
          // to the three parties in proportion, the client's quota never touched.
          moneyAnswer = await compensateNoShowMoney(session.contractId, sessionId);
        }
      },
    );
    // After the lock: completing the contract takes the same lock.
    if (!endedAtClaim) await contractService.checkAndCompleteContract(session.contractId);

    // DQ-2(a): the notices go out only after the money step has answered, and the amount is only stated when it is known.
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
    // Only a COMPLETED ruling costs the client a session (and, on an ended contract, releases the held value).
    // The ruling IS the delivery claim: status DISPUTED -> COMPLETED and the quota claim are one update (F3), so no
    // instant exists where the session is "ruled delivered" but neither charged nor paid.
    deducted = await deductQuotaOnce(
      sessionId,
      session.contractId,
      undefined,
      { from: [SessionStatus.DISPUTED], extra: { ...rulingFields, ...(ctx ? { resolvedByCaseDecisionId: ctx.caseDecisionId } : {}) } },
      {
        // D-NEW-12 + the CaseDecision guard, under the contract lock, before the compare-and-set - for the old route too (no ctx).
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
    // "Not delivered": nothing was consumed, so on an ended contract the held value is refunded to the client.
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

    // Parse datetime. Money-flow plan 3.4: duration comes ONLY from the contract's own
    // frozen snapshot, never the request body — a client calling the API directly used to be
    // able to book e.g. 180 minutes against a package sold as 60.
    const durationMin = contract.sessionDurationMinutes ?? 60;
    const startAt = new Date(`${data.scheduledDate}T${data.scheduledTime}:00`);
    if (isNaN(startAt.getTime())) {
      throw err("Ngày giờ không hợp lệ", 400);
    }
    const endAt = new Date(startAt.getTime() + durationMin * 60 * 1000);

    // Per-slot checks that need no lock: future, 24 h notice, contract validity, PT hours, blocked days.
    const ptAvailability = await availabilityRepository.findByPT(contract.ptUserId);
    await assertSlotAllowedForBooking(contract, ptAvailability, startAt, endAt, data.sessionMode);

    // P0 cluster B1 + B2: the session-limit check and the PT time-conflict check both have to
    // run again right here, inside the same lock as the create — everything validated above
    // (dates, PT availability, blocked days) is static/slow-changing and does not need to be
    // re-checked under lock, but "how many active sessions does this contract have" and "does
    // the PT already have something in this slot" can both change between two concurrent
    // requests. Without the lock, two requests can each read the pre-write count/conflict
    // state, both see room, and both create — one contract oversold, or the PT double-booked.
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
      // The suspension takes this same lock: a booking that passed the check above before the PT was
      // suspended cannot create its session after the suspension has called the PT's sessions off.
      await assertContractAcceptsClientAction(contract, "BOOK_SESSION", tx);

      // Quota A+: a session that turns NO_SHOW books compensatedSessions + 1 in ITS transaction (under the CONTRACT lock, not this per-PT lock). The active count is therefore read FIRST and the contract
      // AFTER it: a no-show that commits between the two reads is then counted twice (as active and as consumed) - stricter, never an extra session. (Read the other way round it would let one through.)
      const activeSessionCount = await sessionRepository.countActiveByContract(contractId, tx);
      const entitled = (await contractRepository.findById(contractId, tx)) ?? freshContract;
      if (getRemainingEntitlements(entitled) <= activeSessionCount) {
        throw err("Hợp đồng đã dùng hết số buổi", 400);
      }

      // ONE schedule lock per person, both participants, sorted order: PT lock -> contract lock -> user-schedule locks.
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
      // Daily cap: REQUESTED + CONFIRMED (+ other live) sessions of the client on this day, under the client lock.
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

  // ── Client books several sessions at once (all-or-nothing) ──────
  /**
   * POST /sessions/batch. Every slot is held to exactly the rules of a single booking (24 h notice, contract
   * validity, PT hours / blocked days, PT overlap, the client's overlap with their OTHER PTs, the daily cap -
   * counted together with the other slots of the batch) plus: no duplicate / overlapping slots inside the batch,
   * and the batch must fit in the contract's remaining sessions. ONE transaction under the same locks as bookSession:
   * either every session is created or none is; a refusal lists the reason per slot (`slotErrors`).
   * The PT gets ONE summary notification, not one per session.
   */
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

      // Both participants' user-schedule locks (sorted) before any client-side read: PT lock -> contract lock -> user locks.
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

      // Daily cap including the batch itself: the client's live sessions on each of these days, plus the batch's own.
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

      // This session is REQUESTED right now, one of the five statuses countActiveByContract
      // treats as still holding a claim — so it is already counted in activeSessionCount, and
      // confirming it (REQUESTED → CONFIRMED, both "holding" statuses) does not add a new
      // claim. The question here is not bookSession's "is there room for one more" (`<=`); it
      // is "does entitlement still cover everything already committed, this session included"
      // — blocked only if entitlement has fallen strictly below what is already held (e.g.
      // another session on the same contract completed/was compensated since this one was
      // requested, using up entitlement this one was counting on).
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
      // Cross-role (BR-31 statuses: only CONFIRMED sessions block a confirmation): the PT is not a client elsewhere at
      // this hour, and the client is not teaching. Both user-schedule locks (sorted) are taken inside.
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

  // ── PT reports the session as delivered ─────────────────────────
  /**
   * Moves the session to PENDING_CLIENT_CONFIRMATION instead of COMPLETED. The PT's word
   * alone no longer consumes the client's quota — the client confirms, disputes, or the
   * auto-confirm job settles it after AUTO_CONFIRM_DAYS.
   */
  async completeSession(sessionId: string, ptUserId: string, ptNotes?: string) {
    const session = await sessionRepository.findById(sessionId);
    if (!session) throw err("Không tìm thấy buổi tập", 404);
    if (session.ptUserId !== ptUserId) throw err("Bạn không có quyền thực hiện thao tác này", 403);
    await assertPtMayActOnContract(ptUserId, session.contractId); // restricted mode: no "report completed" while suspended
    await assertContractRunning(session.contractId); // L2: said first - an ended contract's session is not reportable at all (re-checked under the lock below)
    if (session.status !== SessionStatus.CONFIRMED) {
      throw stateNotAllowed("Không thể hoàn thành buổi tập ở trạng thái hiện tại");
    }
    // P0 cluster B3: "completed" means the whole session happened — gated on scheduledEndAt
    // (not scheduledStartAt), unlike the no-show checks below, which only need to establish
    // that the moment someone was due to arrive has passed. Nothing enforced this before: a
    // PT could report a session delivered seconds after confirming it, well before any actual
    // training took place.
    if (session.scheduledEndAt.getTime() > Date.now()) {
      throw err("Chưa tới giờ kết thúc buổi tập — chưa thể báo hoàn thành", 400);
    }

    const deadline = new Date(Date.now() + AUTO_CONFIRM_MS);
    // N9 / L2: a new completion report is written ONLY while the PT may still act on a RUNNING contract, decided
    // under the same per-PT lock a suspension / ban takes (so "the PT was banned at T" and "this report was
    // created before T" are one ordered fact), and only from CONFIRMED (a session cancelled / called off /
    // settled in the meantime is never overwritten).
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

    // F3: the confirmation IS the state transition - one compare-and-set from PENDING_CLIENT_CONFIRMATION to COMPLETED
    // that also claims the quota. A session cancelled / disputed / ruled / settled in the meantime matches zero rows:
    // it is never overwritten, and neither quota nor money moves for it.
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

    // Quota is deliberately left untouched — an admin decides in resolveDispute.
    // F3: from PENDING_CLIENT_CONFIRMATION only - a confirmation that won the race has already settled the session.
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

  // ── Admin rules on a disputed session ───────────────────────────
  /** Old exit (the route, scripts): the ruling core without a CaseDecision. T0 (slice 2) refuses it when the flag is on. */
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

  // Money-flow plan 4.3: sessions where a client reported this PT as a no-show, awaiting the
  // PT's response.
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
    // L2: nobody cancels (and so nobody is charged / compensated for) a session of an ended contract - said first, so an ended
    // contract is reported as CONTRACT_ENDED even when its ending already called this very session off.
    await assertContractRunning(session.contractId);
    if (
      session.status !== SessionStatus.REQUESTED &&
      session.status !== SessionStatus.CONFIRMED
    ) {
      throw stateNotAllowed("Không thể huỷ buổi tập ở trạng thái hiện tại");
    }

    const isClient = userId === session.clientUserId;
    const otherUserId = isClient ? session.ptUserId : session.clientUserId;

    // Restricted mode applies to the PT cancelling for themselves. A CLIENT cancelling while the PT is
    // restricted pays nothing: the shared matrix's FORCE_MAJEURE row (quota kept, no fee, no payout).
    if (!isClient) await assertPtMayActOnContract(userId, session.contractId);
    const ptRestricted = isClient && (await getBlockingRestriction({ id: session.contractId, ptUserId: session.ptUserId })) !== null;

    // REQUESTED (never confirmed) — nothing was ever committed, so matrix 0.1 does not apply
    // (same distinction addException makes for a not-yet-confirmed session): just cancel, no
    // money or quota either way.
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
      // Owner decision 20/11/2026: no 24 h grace - the outcome no longer depends on how far away the session is.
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

      // Same order deductQuotaOnce uses (charge, then release/compensate; the completion check follows the lock).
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
    // Money-flow plan 4.3: also reachable from PT_NO_SHOW_REPORTED — respondToNoShowReport
    // calls straight into this same function when the PT agrees with the client's report,
    // rather than re-implementing the exact same compensation logic a second time.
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

    // A PT admitting their own absence is not a claim against anyone: settle it straight
    // away as NO_SHOW with no quota cost. Accusing the CLIENT of not showing up DOES cost
    // the client a session, so it goes through the same confirmation window as a completed
    // session rather than being charged on the PT's say-so.
    //
    // Money-flow plan 3.1: routed through the shared matrix (session-outcome.ts) — matrix row
    // 5 always compensates a PT no-show regardless of notice, so the outcome here is fixed,
    // but this call site must still go through the SAME function as addException/cancelSession
    // rather than hardcoding the same values independently.
    if (!isClientNoShow) {
      const outcome = resolveSessionOutcome({ actor: "PT", event: "NO_SHOW" });

      // F4 / D56: the CAS on the status that was read, the compensation and its counters are ONE critical section on
      // the contract (see cancelSession). A session called off / settled meanwhile is never overwritten (409
      // SESSION_ALREADY_PROCESSED), a contract that has ended is refused (409 CONTRACT_ENDED), and the ending's
      // snapshot of compensatedSessions is taken either before this compensation or after it, never half-way.
      //
      // The client is owed one session's value in cash, charged back to the three parties.
      // Money-flow plan 1.6: compensateNoShowMoney does not throw - the session above is already NO_SHOW once it
      // runs and that status guard blocks every future retry through this endpoint, so a thrown error would only hide
      // a stuck-forever compensation. It records a failure for the settlement sweep to retry instead (and the
      // contract's ending refuses to settle while one is unsettled: SESSION_SETTLEMENT_PENDING).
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
        // The compensation's INTENT commits with the status (Phase 0 / D58); the payment-service call is made after the lock.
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
    // Like completeSession (N9 / L2): a NEW claim against the client is only created while the PT may still act
    // on a running contract, under the per-PT lock, from the status that was read.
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

  // ── Client reports the PT never showed up (money-flow plan 4.3) ──────
  // Before this, only the PT could ever call markNoShow — a client whose PT genuinely never
  // showed had no way to report it at all. Parks the session in PT_NO_SHOW_REPORTED until the
  // PT responds; nothing settles (quota untouched, no money moves) until then.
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

    // Race 8 (D57 item 3): this CAS used to run WITHOUT the contract lock, so an ending that had already called the session
    // off (while the contract still read ACTIVE) made it lose with a misleading 409 SESSION_ALREADY_PROCESSED. Under the lock
    // the report either lands before the ending (which then HOLDS it, Decision A) or is refused with CONTRACT_ENDED /
    // CONTRACT_ENDING - the reason the report was refused is always told.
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
      // The PT accepts the client's account — same outcome as a PT self-admitted no-show,
      // reusing that exact logic (compensation, notification) rather than duplicating it.
      return this.markNoShow(sessionId, ptUserId, "PT");
    }

    // DENY — escalate to an admin. Reuses the EXACT same DISPUTED state and admin-resolution
    // flow money-flow plan 4.2 built for the client-confirmation dispute path; the admin
    // screen there does not care which flow put a session into DISPUTED.
    await withRunningContract(session.contractId, async (tx) => {
      const denied = await sessionRepository.transitionStatus(
        sessionId,
        [SessionStatus.PT_NO_SHOW_REPORTED],
        SessionStatus.DISPUTED,
        {
          ptNotes: note?.trim() || "PT phản đối báo cáo vắng mặt của khách",
          // FH-4: keep the client's report time (set by reportPtNoShow) as the dispute's first mark, so the admin SLA
          // age counts from when the client first raised it, not from the PT's denial.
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

  /** Mirror-image of reviewSession: the PT rates the CLIENT's conduct for a completed
   *  session, instead of the client rating the PT. */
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
    // DQ-2(a): a NO_SHOW (PT-fault) session also carries refundState / refundedAmount / refundPendingAmount - how much of the
    // client's refund the ledger really paid (session-refund-state.ts). Best-effort: a failure here never hides the sessions.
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

    // Open-room window: opens ROOM_OPEN_BEFORE_MINUTES early, closes hard at scheduledEndAt.
    // Re-checked on every join (not just the first), same as every other time-gated action in
    // this file — a token handed out before the room opened, or kept past close, would let a
    // stale client tab bypass the window entirely.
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

    // First-arrival attendance, immutable once set — see recordRoomJoin's own doc comment.
    // Best-effort: a write hiccup here must not block the join itself (the room-close sweep's
    // own resolution already treats a session with neither timestamp set conservatively, as
    // "nobody showed", so losing one write here is safe, just less generous to whoever it was).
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
      // So the frontend's room UI (countdown, "closes in 5 min" warning) never has to
      // recompute or hardcode these constants itself.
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
      // Privacy: a PT works with the client's name, avatar and goal, never their contact e-mail (same shaping as GET /contracts/pt) -
      // not on the profile, and not on the contract row that rides along (the legacy signer address the client gave on old rows).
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
      // P0 cluster H1: kept accepted-but-ignored on the input type only so a stale client
      // still sending it does not fail request validation — the actual end time is always
      // server-computed below, never read from here.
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

    // Only one open request per session. Without this both sides can have a proposal in
    // flight at once, and whichever is accepted second silently overwrites the first.
    const open = await sessionRepository.findOpenRescheduleRequest(sessionId);
    if (open) {
      throw err("Buổi tập này đang có một yêu cầu dời lịch chờ phản hồi", 409);
    }

    // At most two moves per session, counting both sides. Past that the honest option is to
    // cancel rather than keep pushing the booking around.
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

    // P0 cluster H1: duration comes ONLY from the contract's own frozen snapshot, never the
    // request body — exactly the same discipline bookSession already follows (money-flow
    // plan 3.4). A direct-API caller used to be able to propose e.g. a 180-minute session
    // against a package sold as 60, by simply naming a different proposedEndAt.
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

    // The proposed slot has to survive the SAME checks a fresh booking does. Skipping this
    // was the real hole: a reschedule could put the trainer in two places at once, or outside
    // the hours they published, with no error at all.
    await assertSlotBookable(
      session.ptUserId,
      proposedStart,
      proposedEnd,
      sessionId,
    );
    // Owner rule 19/11/2026: the new date must also be covered by the client's gym membership (active or queued renewal).
    await assertGymMembershipCoversSession(contract, proposedStart, session.sessionMode);
    // ...and the client must be free then too (re-checked under lock on accept).
    await assertClientSlotFree(session.clientUserId, proposedStart, proposedEnd, isClient ? "CLIENT" : "PT", sessionId);
    // ...and neither participant may be busy in their OTHER role then (re-checked under the locks on accept).
    await assertNoCrossRoleConflict({
      ptUserId: session.ptUserId,
      clientUserId: session.clientUserId,
      startAt: proposedStart,
      endAt: proposedEnd,
      actor: isClient ? "CLIENT" : "PT",
      excludeSessionId: sessionId,
    });
    // Daily cap on the target day (same 409 CLIENT_DAILY_SESSION_LIMIT as booking; the moved session is not counted).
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

    // The session deliberately stays CONFIRMED. A proposal is an offer, not a change: until
    // the other side accepts, the original booking is still what both parties owe each other,
    // and the old time is still the time to turn up at.
    //
    // The previous code cast "RESCHEDULE_PENDING" to SessionStatus with a comment hoping the
    // value existed. It does not, so every valid proposal died on a 500 from the status
    // update — after the request row had already been written, which is why the "only one
    // open request" rule appeared to work while nothing else did.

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
      // "SESSION_UPDATE" is not a NotificationEventType, so Prisma rejected every one of
      // these and the .catch swallowed it: the other party was never told a proposal had
      // been made. The enum has had the right value all along.
      eventType: "SESSION_RESCHEDULE_REQUESTED",
      entityType: "SESSION",
      entityId: sessionId
    }).catch((err: unknown) =>
      logger.error({ error: "booking.service reschedule-request notification failed", sessionId, message: (err as Error)?.message }),
    );

    return request;
  },

  /**
   * The requester withdraws their own proposal. Only they may do it, and only while it is
   * still open — once the other side has answered, the answer stands.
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
   * Every proposal ever made on a session, newest first. Exists for dispute resolution —
   * "who moved this, when, and why" has to be answerable after the fact.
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
      // Money-flow plan 3.2 / P0 cluster H2: requestReschedule checked this SLOT was free at
      // proposal time, but that check-then-write gap is the EXACT same race B2 closed for
      // booking itself — two concurrent accepts (or an accept racing a fresh booking) could
      // both pass the conflict check before either commits. Runs inside the same per-PT
      // advisory lock bookSession uses: the conflict re-check and both writes below are now
      // one atomic unit, not three separate statements a concurrent call can interleave with.
      // Membership on the proposed date, re-asked at acceptance (outside the lock: it is a call to gym-service, and a refusal changes nothing).
      const membershipContract = await contractRepository.findById(session.contractId);
      if (membershipContract) await assertGymMembershipCoversSession(membershipContract, request.proposedStartAt, session.sessionMode);
      await withPtScheduleLock(session.ptUserId, null, async (tx) => {
        // Both participants' user-schedule locks first (sorted) - see sessionRepository.lockUserSchedules.
        await sessionRepository.lockUserSchedules(tx, [session.ptUserId, session.clientUserId]);
        // B27: time has passed since the proposal - the 24 h lead time and the contract window are re-checked
        // at the moment of acceptance, on the contract as it is now.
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
        // Daily cap re-checked at accept time under the client lock: a booking made since the proposal may have filled the day.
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

    // The session's time changing is the single most disputed fact in this flow — "I was
    // never told it moved" is answered here, with who accepted and what the time was before.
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
        // On a rejection the session keeps its original time; spell that out rather than
        // leaving the reader to infer it from the action name.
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
        // Same invalid enum value as on the request side — the answer never reached the
        // person who had asked. The event type has to match the branch, or an acceptance
        // and a rejection arrive looking identical to anything that filters on it.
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
