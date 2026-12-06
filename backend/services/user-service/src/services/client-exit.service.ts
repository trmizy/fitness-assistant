import { logger } from "@gym-coach/shared";
import { AuditEntityType, ContractStatus, SessionStatus } from "../generated/prisma";
import { prisma } from "../repositories/profile.repository";
import { contractRepository } from "../repositories/contract.repository";
import { auditService } from "./audit.service";
import {
  beginContractTermination,
  completeContractTermination,
  countUnresolvedSessions,
  isContractEnded,
  moneyBreakdown,
  registerTerminationHooks,
  settleContractTermination,
  settleUnsettledSessionMoneyFirst,
  terminateContractMoney,
  terminationTermsFor,
  type TerminationHooks,
  type TerminationIntent,
  type TerminationReason,
} from "./contract-payout.service";
import { ptTxOptions } from "./contract-lock";
import { notificationService } from "./notification.service";
import { ptDeactivationService } from "./pt-deactivation.service";
import {
  CLIENT_EXIT_ACCEPTANCE_TTL_MS,
  CLIENT_EXIT_DUE_TO_PT_RESTRICTION,
  clientExitOverrideWhilePtRestricted,
  getBlockingRestriction,
  hasFreshExitAcceptance,
  isLivePaidContract,
  lockPt,
} from "./pt-restriction.service";
import { assertNotSynthetic } from "./synthetic-guard.util";

/**
 * Client tự kết thúc hợp đồng của mình khi PT của hợp đồng đang bị hạn chế.
 *
 * Client vẫn gọi endpoint terminate sẵn có với lý do họ luôn gửi, CLIENT_CANCELLED. SERVER, không phải request, quyết định đây có phải lần thoát không phí không:
 * điều kiện chính xác xem {@link clientExitOverrideWhilePtRestricted}. Khi các điều kiện đó đúng thì việc kết thúc được tất toán là CLIENT_EXIT_DUE_TO_PT_RESTRICTION (payment-service:
 * hoàn 100% phần chưa dùng, không phí, không đền cho PT, PT không có lỗi); nếu không thì là lần client huỷ thường, giống hệt trước đây.
 *
 * NHẤT QUÁN VỚI MỘT LẦN GỠ HẠN CHẾ (toàn bộ lý do của cấu trúc bên dưới). "PT đang bị hạn chế" và "hoàn tiền được tính như một lần thoát" phải là một sự thật, nên bước kiểm tra và bước tiền
 * chạy trong CÙNG đoạn găng mà code đình chỉ / gỡ / khoá dùng để đổi hạn chế: advisory lock theo transaction của PT (lockPt). Khoá được lấy trước, hợp đồng và hạn chế được đọc lại dưới khoá,
 * và giữ tới khi lời gọi tiền và việc ghi trạng thái có điều kiện xong. Vì vậy với một lần gỡ đua với một lần thoát:
 *   · lần gỡ commit trước  -> lần đọc lại của việc thoát không thấy hạn chế -> thành CLIENT_CANCELLED thường (request được xử lý đúng như nó là; PT đã chạy lại);
 *   · lần thoát lấy khoá trước -> lần gỡ chờ nó; khi lần gỡ chạy hợp đồng đã CANCELLED nên không bị kéo dài hay hồi sinh (closeEpisode chỉ đụng hợp đồng ACTIVE).
 * Khoá PT chỉ được giữ cho phần QUYẾT ĐỊNH: điều khoản của lần thoát được quyết định và GHI BỀN (beginContractTermination: lý do đã ghi, dòng ý định CONTRACT_TERMINATION của hợp đồng) bên trong nó,
 * còn lời gọi payment-service được thực hiện SAU khi nhả khoá (completeContractTermination). Một khi đã ghi thì điều khoản không đổi: một lần gỡ rơi vào giữa lời gọi tiền không tính lại giá lần thoát,
 * và lần thử lại (hoặc sweep tất toán) hoàn tất cùng một lần kết thúc. Trước đây một lần gỡ, một lần đình chỉ và một lần đặt lịch cho PT đó phải chờ các lời gọi payment-service (20 giây mỗi lần, tối đa 3 lần thử).
 * Khoá chỉ là mutex: ở đây không ghi gì qua connection của chính khoá.
 */

/** What the client-facing "Lý do" of the contract (and of each session called off) says. */
export const CLIENT_EXIT_CANCEL_REASON =
  "Hợp đồng được kết thúc theo yêu cầu của bạn vì huấn luyện viên đang tạm ngưng hoạt động. Bạn được hoàn lại toàn bộ giá trị các buổi chưa tập, không mất phí; các buổi chưa diễn ra không bị tính vắng và không bị trừ.";

export const SESSION_CANCELLED_CLIENT_EXIT = "SESSION_CANCELLED_CLIENT_EXIT_PT_RESTRICTED";

/** Từ chối có mã máy đọc được: client kỳ vọng lần thoát không phí nhưng điều khoản đang áp dụng đã khác. */
export const PT_RESTRICTION_LIFTED = "PT_RESTRICTION_LIFTED";

/**
 * Các buổi mà lần thoát của client huỷ như gián đoạn hành chính: mọi thứ chưa diễn ra. CỐ Ý KHÔNG có trong danh sách: báo cáo "PT không tới" của chính client
 * (PT không còn trả lời được nữa nên việc kết thúc GIỮ nó như buổi bị tranh chấp cho admin phán: holdUnansweredNoShowReports), PENDING_CLIENT_CONFIRMATION và DISPUTED. Các buổi đó giữ nguyên trạng thái
 * và giá trị của chúng bị GIỮ (UNRESOLVED_SESSION_STATUSES) tới khi confirm / dispute / phán quyết admin sẵn có quyết định.
 */
const SESSIONS_CALLED_OFF_ON_EXIT: SessionStatus[] = [SessionStatus.REQUESTED, SessionStatus.CONFIRMED];

export type ClientTerminationMode =
  /** This call ended the contract as the no-penalty exit. */
  | "EXIT_DUE_TO_PT_RESTRICTION"
  /** The conditions did not hold: the ordinary client cancellation, exactly as before. */
  | "ORDINARY"
  /** Hợp đồng đã được kết thúc bằng lần thoát này (request lặp lại / đồng thời): cùng trạng thái, cùng kết quả sổ cái. */
  | "ALREADY_EXITED"
  /** Người khác đã kết thúc hợp đồng theo cách khác trong lúc request này đang xử lý; không ghi đè gì. */
  | "ALREADY_ENDED";

export interface ClientTerminationOutcome {
  mode: ClientTerminationMode;
  /** The reason now recorded on the contract (what the response reports). */
  reason: string;
  /** What payment-service answered (the replayed result for ALREADY_*). */
  settlement: any;
  statusBefore: ContractStatus;
  restrictionId: string | null;
  sessionsClosed: number;
  /** Số buổi chờ xác nhận / bị tranh chấp mà payment-service GIỮ giá trị (0 ở đường thường). */
  unresolvedSessions: number;
  /** True khi lần gọi này hoàn tất một lần thoát mà server đã chấp nhận trước đó, sau khi hạn chế đã kết thúc. */
  acceptedBeforeRelease: boolean;
}

/** Test seams — production passes none. */
export interface ClientExitOptions {
  /** Chạy sau khi lần xem không khoá quyết định lần thoát có thể áp dụng, ngay trước khi xin khoá. */
  beforeLock?: () => Promise<void>;
  /** Request metadata for the audit row. */
  audit?: { ipAddress?: string | null; userAgent?: string | null };
  /**
   * Client đã được cho xem (và xác nhận) điều khoản không phí. Nếu dưới khoá điều khoản đó không còn áp dụng thì không huỷ gì và request bị từ chối 409 PT_RESTRICTION_LIFTED kèm điều khoản đang áp dụng:
   * không bao giờ lặng lẽ biến thành một lần huỷ thường có phí.
   */
  expectNoPenalty?: boolean;
}

export class ClientExitError extends Error {
  status: number;
  code?: string;
  /** Extra fields for the HTTP error body (e.g. the fresh preview of the terms now applying). */
  extra?: Record<string, unknown>;
  constructor(message: string, status: number, code?: string, extra?: Record<string, unknown>) {
    super(message);
    this.name = "ClientExitError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/**
 * Huỷ ngay lúc này sẽ làm gì, cho endpoint xem trước và body 409. Điều khoản được suy ra bằng CÙNG quyết định (clientExitOverrideWhilePtRestricted) và CÙNG helper điều khoản (terminationTermsFor) mà lần thực thi dùng,
 * và hỏi payment-service đúng lý do và số buổi bị giữ mà lệnh terminate sẽ gửi, nên báo giá và thực thi không thể lệch nhau. Trả null khi hợp đồng không có gì để phân tích.
 */
export async function previewClientExit(contractId: string): Promise<Record<string, any> | null> {
  const contract = await contractRepository.findById(contractId);
  if (!contract) return null;
  assertNotSynthetic(contract);
  const active = contract.status === ContractStatus.ACTIVE;
  const override = active ? await clientExitOverrideWhilePtRestricted(contract, "CLIENT_CANCELLED", contract.clientUserId) : null;
  const reasonIfCancelledNow: TerminationReason | null = active ? (override ? CLIENT_EXIT_DUE_TO_PT_RESTRICTION : "CLIENT_CANCELLED") : null;
  const terms = reasonIfCancelledNow ? await terminationTermsFor(contract.id, reasonIfCancelledNow) : undefined;
  const breakdown = await moneyBreakdown(contract.id, terms);
  if (!breakdown) return null;
  // Hợp đồng chưa từng được trả thì không có gì để hoàn. Công thức vẫn tính giá (chưa trả), từng khiến hợp đồng chưa trả báo "bạn nhận lại 2.700.000"; giờ không đưa ước tính nào và nói rõ vì sao.
  // Hợp đồng đã trả không bị đổi, và không phép tính tất toán nào đổi (chỉ là bản xem trước).
  //
  // Hợp đồng đã kết thúc (hoàn thành / hết hạn / huỷ / từ chối) không huỷ lại được nên "huỷ ngay thì hoàn bao nhiêu" vô nghĩa; công thức vẫn in ra một con số (từng báo 828.000 trên hợp đồng đã huỷ và hoàn 920.000).
  // Không đưa gì, và nói rõ vì sao.
  // Hợp đồng chưa trả thì chưa có gì vào hệ thống, nên không được hiển thị cho PT khoản tiền "đang chờ" của nó: `stillPending` là null + `stillPendingAvailable:false` (không phải số 0 trông như số tiền thật).
  // Chỉ là bản xem trước; hợp đồng đã trả và còn sống được trả đúng như trước.
  const ended = isContractEnded(contract);
  const refundEstimate = ended
    ? { refundIfCancelledNow: null, refundEstimateAvailable: false, refundEstimateUnavailableReason: "CONTRACT_ENDED" }
    : breakdown.paid === false
      ? { refundIfCancelledNow: null, refundEstimateAvailable: false }
      : {};
  const pendingMoney = breakdown.paid === false ? { stillPending: null, stillPendingAvailable: false } : {};
  return {
    ...breakdown,
    ...refundEstimate,
    ...pendingMoney,
    canExitWithoutPenalty: Boolean(override),
    exitReasonIfCancelledNow: reasonIfCancelledNow,
    // On an ended exit, how many sessions are still waiting for a decision.
    unresolvedSessions: terms ? terms.unresolvedSessions : isContractEnded(contract) ? await countUnresolvedSessions(contract.id) : 0,
  };
}

/** Từ chối một request expectNoPenalty mà điều khoản không còn đúng, kèm điều khoản đang đúng. */
async function liftedError(contractId: string): Promise<ClientExitError> {
  const currentTerms = await previewClientExit(contractId).catch(() => null);
  return new ClientExitError(
    "Điều kiện rút không mất phí không còn áp dụng. Hợp đồng chưa bị kết thúc; vui lòng xem điều kiện hiện tại và xác nhận lại.",
    409,
    PT_RESTRICTION_LIFTED,
    { currentTerms },
  );
}

function ptExitNoticeText(packageName: string, held: number): string {
  const heldText = held > 0 ? ` ${held} buổi đang chờ khách xác nhận hoặc phân xử vẫn được xử lý như bình thường và được tính khi có kết quả.` : "";
  return (
    `Khách của hợp đồng "${packageName}" đã kết thúc hợp đồng trong lúc tài khoản của bạn tạm ngưng hoạt động để rà soát. ` +
    `Các buổi chưa tập đã được hoàn lại cho khách; bạn không bị tính vắng mặt và không bị phạt.${heldText}`
  );
}

/** Các hook commit cùng lần ghi trạng thái của lần thoát: thông báo cho PT (lưu cùng trạng thái, đẩy sau khi commit). */
function exitHooks(): TerminationHooks {
  const published: unknown[] = [];
  return {
    inStatusWrite: async (ntx, { contract, terms }) => {
      const row = await notificationService.createInTx(ntx, {
        userId: contract.ptUserId,
        text: ptExitNoticeText(contract.packageName, terms.unresolvedSessions),
        eventType: "CONTRACT_CANCELLED",
        entityType: "CONTRACT",
        entityId: contract.id,
        link: "/pt/contracts",
      });
      if (row) published.push(row);
    },
    // Chỉ đẩy bây giờ, sau khi các dòng đã commit cùng trạng thái; sập trước đó mất lần đẩy, không mất thông báo.
    afterCommit: () => {
      published.forEach((n) => notificationService.publish(n));
    },
  };
}
// Sweep / lần thử lại hoàn tất một lần thoát mà request gốc không làm được vẫn commit thông báo cho PT cùng trạng thái.
registerTerminationHooks(CLIENT_EXIT_DUE_TO_PT_RESTRICTION, exitHooks);

/** Hợp đồng mà lần thoát đã kết thúc: phát lại lời gọi tiền (idempotent) và báo trạng thái đã lưu. */
async function replayIfAlreadyExited(row: NonNullable<Awaited<ReturnType<typeof contractRepository.findById>>>) {
  if (row.terminationReason !== CLIENT_EXIT_DUE_TO_PT_RESTRICTION) return null;
  // Lời gọi sổ cái mang khoá ổn định CONTRACT_TERMINATE:<id> nên payment-service phát lại kết quả đầu thay vì hoàn lần nữa; trạng thái đã là cuối nên không ghi đè gì.
  const settled = await settleContractTermination(row.id, CLIENT_EXIT_DUE_TO_PT_RESTRICTION);
  return {
    mode: "ALREADY_EXITED" as const,
    reason: CLIENT_EXIT_DUE_TO_PT_RESTRICTION as string,
    settlement: settled?.result ?? null,
    statusBefore: row.status,
    restrictionId: null,
    sessionsClosed: 0,
    unresolvedSessions: await countUnresolvedSessions(row.id),
    acceptedBeforeRelease: false,
  };
}

async function ordinaryCancellation(contractId: string, statusBefore: ContractStatus): Promise<ClientTerminationOutcome> {
  const settlement = await terminateContractMoney(contractId, "CLIENT_CANCELLED");
  return {
    mode: "ORDINARY",
    reason: "CLIENT_CANCELLED",
    settlement,
    statusBefore,
    restrictionId: null,
    sessionsClosed: 0,
    unresolvedSessions: 0,
    acceptedBeforeRelease: false,
  };
}

/**
 * Kết thúc `contractId` thay mặt client của nó (người yêu cầu CLIENT_CANCELLED). Bên gọi đã kiểm header danh tính; hàm này kiểm lại người gọi đúng là client của hợp đồng và từ chối nếu không,
 * để không ai khác tới được lần thoát này qua hàm này.
 */
export async function terminateAsClient(
  contractId: string,
  clientUserId: string,
  options: ClientExitOptions = {},
): Promise<ClientTerminationOutcome> {
  const first = await contractRepository.findById(contractId);
  if (!first) throw new ClientExitError("Contract not found", 404);
  if (first.clientUserId !== clientUserId) throw new ClientExitError("Not the client of this contract", 403);
  assertNotSynthetic(first);

  const replay = await replayIfAlreadyExited(first);
  if (replay) return replay;

  // Lần xem không khoá, chỉ để khỏi lấy khoá PT cho trường hợp thường. Không bao giờ được tin: nếu nó nói "bị hạn chế" thì quyết định thật được làm lại dưới khoá; nếu nói "không bị hạn chế" thì request
  // đơn giản được xử lý như lần huỷ thường mà nó đã là lúc đó (một lần đình chỉ bắt đầu ngay sau không đổi một request đang được xử lý).
  const mayQualify =
    isLivePaidContract(first) && (hasFreshExitAcceptance(first) || (await getBlockingRestriction(first)) !== null);
  if (!mayQualify) {
    if (options.expectNoPenalty) throw await liftedError(contractId);
    return ordinaryCancellation(contractId, first.status);
  }

  // Các bước tiền cấp buổi còn dở (giải ngân / đền bù thất bại trước đó) được tất toán TRƯỚC khi lấy khoá PT, để không bao giờ chờ mạng dưới khoá
  // (bản thân việc kết thúc từ chối được ghi khi còn bước dở).
  const sessionMoneyPlan = await settleUnsettledSessionMoneyFirst(contractId);

  await options.beforeLock?.();

  type Decided =
    | { kind: "REPLAY"; row: NonNullable<Awaited<ReturnType<typeof contractRepository.findById>>> }
    | { kind: "NOT_APPLICABLE" }
    | {
        kind: "RECORDED";
        fresh: NonNullable<Awaited<ReturnType<typeof contractRepository.findById>>>;
        override: NonNullable<Awaited<ReturnType<typeof clientExitOverrideWhilePtRestricted>>>;
        restrictionId: string | null;
        sessionsClosed: number;
        intent: TerminationIntent;
      };

  const decided = await prisma.$transaction(
    async (tx): Promise<Decided> => {
      await lockPt(tx, first.ptUserId);

      // Everything below reads fresh state UNDER the lock.
      const fresh = await contractRepository.findById(contractId, tx);
      if (!fresh) throw new ClientExitError("Contract not found", 404);
      if (fresh.terminationReason === CLIENT_EXIT_DUE_TO_PT_RESTRICTION) return { kind: "REPLAY", row: fresh };

      const override = await clientExitOverrideWhilePtRestricted(fresh, "CLIENT_CANCELLED", clientUserId, tx);
      if (!override) return { kind: "NOT_APPLICABLE" }; // lifted (or the contract moved on) since the unlocked look → refused / ordinary, below

      // ACCEPTANCE (bổ sung 11/10, B). The check above and this write both happen under the PT lock, which a
      // lift also needs - so "the terms held" and "the server accepted them" are one fact. The write goes
      // through the shared client, not the lock's transaction: it is durable NOW, before any money call, so
      // a retry after payment-service failed (even one that lands after the PT was reinstated) finds it and
      // completes with the terms that were accepted. A stale acceptance (older than the TTL) is renewed.
      if (!override.priorAcceptance) {
        const now = new Date();
        await prisma.contract.updateMany({
          where: {
            id: fresh.id,
            status: ContractStatus.ACTIVE,
            OR: [{ clientExitAcceptedAt: null }, { clientExitAcceptedAt: { lt: new Date(now.getTime() - CLIENT_EXIT_ACCEPTANCE_TTL_MS) } }],
          },
          data: {
            clientExitAcceptedAt: now,
            clientExitRestrictionId: override.restriction && override.restriction.id !== "LEGACY_FLAG" ? override.restriction.id : null,
          },
        });
      }
      const restrictionId = override.restriction?.id ?? fresh.clientExitRestrictionId ?? null;

      // 1. Huỷ những gì còn mở, trước bước tiền / trạng thái như luồng gỡ khi khoá: nếu bên dưới có gì lỗi thì hợp đồng vẫn ACTIVE và lần thử lại tìm thấy nó. Hành chính:
      // CANCELLED, giữ hạn mức, không no-show, không đền, cancelledBy = SYSTEM (không phải id của PT).
      const sessionsClosed = await ptDeactivationService.cancelOpenSessions(fresh, CLIENT_EXIT_CANCEL_REASON, {
        adminId: clientUserId,
        seq: null,
        sessionAuditAction: SESSION_CANCELLED_CLIENT_EXIT,
        sessionAuditExtra: restrictionId ? { restrictionId } : undefined,
        statuses: SESSIONS_CALLED_OFF_ON_EXIT,
      });

      // 2. GHI NHẬN việc kết thúc với điều khoản vừa quyết định: từ đây hợp đồng là ENDING, điều khoản cố định, và lời gọi tiền bên dưới có thể được thực hiện (và bất kỳ ai lặp lại) mà không cần khoá này.
      const intent = await beginContractTermination(
        fresh.id,
        CLIENT_EXIT_DUE_TO_PT_RESTRICTION,
        { cancelledBy: clientUserId, cancellationReason: CLIENT_EXIT_CANCEL_REASON },
        { drain: false, plan: sessionMoneyPlan },
      );
      if (!intent) throw new ClientExitError("Contract not found", 404);
      return { kind: "RECORDED", fresh, override, restrictionId, sessionsClosed, intent };
    },
    ptTxOptions(),
  );

  if (decided.kind === "REPLAY") return (await replayIfAlreadyExited(decided.row))!;
  if (decided.kind === "NOT_APPLICABLE") {
    // Điều khoản client đã xác nhận không còn đúng (đã gỡ hạn chế từ lần xem không khoá): từ chối, không bao giờ lặng lẽ tính lại giá.
    if (options.expectNoPenalty) throw await liftedError(contractId);
    return ordinaryCancellation(contractId, first.status);
  }

  const { fresh, override, restrictionId, sessionsClosed, intent } = decided;

  // 3. Đường tiền chung, NGOÀI mọi khoá. Gửi payment-service đúng thứ mọi lần kết thúc gửi (số buổi đã dùng / đã đền, số đã giải ngân, tham số holdback) và KHÔNG gửi số tiền nào; khoản hoàn được tính ở đó từ sổ cái.
  // Các buổi chờ xác nhận / bị tranh chấp không bị huỷ: giá trị của chúng bị GIỮ (body terminate mang `unresolvedSessions`), và thông báo cho PT được lưu trong CÙNG transaction với lần ghi trạng thái nên sập không thể làm mất hay lặp nó.
  // Nếu một lần kết thúc với lý do KHÁC đã được ghi cho hợp đồng này thì lần đó được hoàn tất (lý do của nó không bao giờ bị tính lại) và không gửi thông báo thoát.
  const settled = await completeContractTermination(intent, intent.reason === CLIENT_EXIT_DUE_TO_PT_RESTRICTION ? exitHooks() : undefined);

  if (!settled.statusWritten) {
    // Người khác đã kết thúc hợp đồng giữa lúc ghi nhận và lúc ghi (vd luồng gỡ khi khoá), hoặc đó là lần kết thúc với lý do khác. Lời gọi tiền phát lại kết quả idempotent của nó; lần gọi này không đổi và không ghi gì.
    const stored = settled.contract.terminationReason ?? intent.reason;
    return {
      mode: stored === CLIENT_EXIT_DUE_TO_PT_RESTRICTION ? "ALREADY_EXITED" : "ALREADY_ENDED",
      reason: stored,
      settlement: settled.result,
      statusBefore: settled.contract.status,
      restrictionId,
      sessionsClosed,
      unresolvedSessions: settled.unresolvedSessions,
      acceptedBeforeRelease: false,
    };
  }

  // 4. The audit row - one, written by the call that really changed the status.
  await auditService.record({
    actorUserId: clientUserId,
    action: "CONTRACT_TERMINATED",
    entityType: AuditEntityType.CONTRACT,
    entityId: fresh.id,
    metadata: {
      reason: CLIENT_EXIT_DUE_TO_PT_RESTRICTION,
      requestedReason: "CLIENT_CANCELLED",
      actorRole: "CLIENT",
      restrictionId,
      restrictionType: override.restriction?.type ?? null,
      acceptedBeforeRelease: override.restriction === null,
      unresolvedSessions: settled.unresolvedSessions,
      refund: settled.result?.refund ?? null,
      statusBefore: fresh.status,
      sessionsClosed,
    },
    ...options.audit,
  });
  logger.info(
    `[ClientExit] contract=${fresh.id} client=${clientUserId} left a restricted PT (episode ${restrictionId}); sessions closed=${sessionsClosed}`,
  );
  return {
    mode: "EXIT_DUE_TO_PT_RESTRICTION",
    reason: CLIENT_EXIT_DUE_TO_PT_RESTRICTION,
    settlement: settled.result,
    statusBefore: fresh.status,
    restrictionId,
    sessionsClosed,
    unresolvedSessions: settled.unresolvedSessions,
    acceptedBeforeRelease: override.restriction === null,
  };
}
