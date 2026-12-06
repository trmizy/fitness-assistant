import { AuditEntityType, SessionDisputeType, SessionMode, SessionStatus } from "../generated/prisma";
import { notificationService } from "./notification.service";
import { sessionRepository } from "../repositories/session.repository";
import { auditService, SYSTEM_ACTOR } from "./audit.service";
import { endOpenRoomCall } from "./open-room-call.service";

/**
 * Điều xảy ra với CÁC BUỔI của một hợp đồng khi hợp đồng kết thúc, với MỌI lý do kết thúc.
 *
 * Một hợp đồng được kết thúc bởi một routine (settleContractTermination trong contract-payout.service.ts) và routine đó xử lý các buổi THEO TRẠNG THÁI, không bao giờ huỷ hàng loạt một lượt:
 *
 *   chưa bắt đầu   REQUESTED / CONFIRMED (đã đặt, chưa giao)
 *                  -> CANCELLED tại đây, kèm lý do của việc kết thúc. Không bao giờ là no-show của PT hay client, không bao giờ tính vào hạn mức, không đền: giá trị của buổi đơn giản là một phần giá trị chưa dùng
 *                     của hợp đồng mà công thức hoàn tiền của việc kết thúc tự tính.
 *   đã hoàn thành  COMPLETED (client xác nhận / tự xác nhận / phán là đã giao) -> để nguyên, lịch sử và quyền tiền nó đã tạo không bị đụng.
 *   đang chờ       PENDING_CLIENT_CONFIRMATION -> để nguyên (giá trị bị GIỮ và được tất toán theo luồng confirm / dispute / auto-confirm của chính nó).
 *   bị tranh chấp  DISPUTED -> để nguyên (bị giữ chờ admin phán; không bao giờ tự xác nhận, không bao giờ huỷ như chưa giao, không bao giờ giải ngân).
 *   chưa trả lời   PT_NO_SHOW_REPORTED (báo cáo "PT không tới" của client mà PT chưa trả lời; sau khi kết thúc không ai trả lời được) -> bị GIỮ như buổi bị tranh chấp. Nó thành buổi DISPUTED loại PT_NO_SHOW_CLAIM
 *                  (holdUnansweredNoShowReports bên dưới) nên hiện trong hàng đợi tranh chấp của admin và phán quyết của admin tất toán giá trị của nó một lần. Không bao giờ huỷ-và-hoàn theo mức của việc kết thúc, không bao giờ
 *                  hoàn thành, không bao giờ kết luận là PT no-show, không đền trước khi có phán quyết.
 *   đã ở trạng thái cuối  CANCELLED / NO_SHOW -> để nguyên; không bao giờ ghi đè lên một trạng thái đã tất toán.
 *
 * Vì sao có file này: trước đây chỉ lần client thoát khỏi PT bị hạn chế và luồng gỡ khi khoá PT mới huỷ các buổi của họ. Mọi kiểu kết thúc khác (client huỷ, PT huỷ, hai bên thoả thuận, hết hạn, admin, vắng mặt lặp lại,
 * hoàn thành tự nhiên) để các buổi REQUESTED/CONFIRMED treo trên hợp đồng đã kết thúc, và các buổi đó vẫn kích hoạt được tiền: PT chặn ngày hay huỷ muộn, PT nhận vắng mặt, sweep đóng phòng, một lần vào phòng:
 * khoản đền bị trả LẦN THỨ HAI, lấy từ số dư AVAILABLE chung của PT (tức tiền của hợp đồng khác).
 */
export const NOT_STARTED_SESSION_STATUSES: SessionStatus[] = [SessionStatus.REQUESTED, SessionStatus.CONFIRMED];

/** Hành động audit ghi cho buổi mà routine này huỷ (bên gọi có thể thay bằng của mình). */
export const SESSION_CANCELLED_CONTRACT_ENDED = "SESSION_CANCELLED_CONTRACT_ENDED";

/** Một buổi mà trạng thái cứ đổi dưới chân ta được đọc lại chừng này lần trước khi đơn vị công việc thất bại. */
const MAX_SESSION_PASSES = 3;

export interface CallOffContext {
  /** Ai được dòng audit ghi là actor (admin / client kích hoạt việc kết thúc, hoặc SYSTEM). */
  actorUserId: string;
  /** The lock command's sequence number, when the ending comes from the PT-lock stream. */
  seq?: bigint | null;
  /** Hành động audit cho mỗi buổi bị huỷ; {@link SESSION_CANCELLED_CONTRACT_ENDED} khi vắng. */
  auditAction?: string;
  /** Extra audit metadata for each called-off session. */
  auditExtra?: Record<string, unknown>;
  /** Which open sessions to call off; {@link NOT_STARTED_SESSION_STATUSES} when absent. */
  statuses?: SessionStatus[];
}

/**
 * Huỷ các buổi của một hợp đồng còn ở `ctx.statuses` (mặc định: các buổi chưa bắt đầu), từng buổi một, mỗi buổi bằng compare-and-swap trên trạng thái nó được đọc: buổi đã đi tiếp trong lúc đó (PT báo đã giao, client đã xác nhận)
 * không bao giờ bị ghi đè; nó được đọc lại ở lượt sau và nếu không còn trong tập thì để yên. Idempotent. Ném lỗi nếu sau lượt cuối vẫn còn buổi mở, để hợp đồng vẫn "cần xử lý" và bên gọi thử lại.
 *
 * `cancelledBy` là SYSTEM, không bao giờ id của một người: một hợp đồng đã kết thúc không phải là PT huỷ buổi.
 */
export async function callOffOpenSessions(contractId: string, reason: string, ctx: CallOffContext): Promise<number> {
  const statuses = ctx.statuses ?? NOT_STARTED_SESSION_STATUSES;
  let cancelled = 0;
  for (let pass = 0; pass <= MAX_SESSION_PASSES; pass++) {
    const open = await sessionRepository.findByContractInStatuses(contractId, statuses);
    if (open.length === 0) return cancelled;
    if (pass === MAX_SESSION_PASSES) {
      throw new Error(`${open.length} session(s) of contract ${contractId} kept changing state - could not call them off`);
    }
    for (const session of open) {
      const won = await sessionRepository.transitionStatus(session.id, [session.status], SessionStatus.CANCELLED, {
        cancelledBy: SYSTEM_ACTOR,
        cancellationReason: reason,
      });
      if (!won) continue;
      cancelled++;
      if (session.sessionMode === SessionMode.ONLINE) endOpenRoomCall(session.id, "contract_ended");
      await auditService.record({
        actorUserId: ctx.actorUserId,
        action: ctx.auditAction ?? SESSION_CANCELLED_CONTRACT_ENDED,
        entityType: AuditEntityType.SESSION,
        entityId: session.id,
        metadata: {
          seq: ctx.seq == null ? null : ctx.seq.toString(),
          contractId,
          statusBefore: session.status,
          // The client's "PT never showed" report is closed without anyone ruling on it.
          ptNoShowReportClosedUnadjudicated: session.status === SessionStatus.PT_NO_SHOW_REPORTED,
          reason,
          ...ctx.auditExtra,
        } as any,
      });
    }
  }
  return cancelled; // not reached: the last pass either returned or threw
}

/** Hành động audit ghi cho báo cáo "PT không tới" của client mà một lần kết thúc biến thành tranh chấp bị giữ. */
export const SESSION_NO_SHOW_REPORT_HELD = "SESSION_NO_SHOW_REPORT_HELD_CONTRACT_ENDED";

export interface HoldContext {
  actorUserId: string;
  terminationReason?: string;
  seq?: bigint | null;
}

/**
 * Một buổi ở PT_NO_SHOW_REPORTED lúc hợp đồng kết thúc (client nói PT không tới, PT chưa trả lời) bị GIỮ, không bị huỷ: một compare-and-set chuyển nó sang DISPUTED (disputeType PT_NO_SHOW_CLAIM, giữ nguyên `disputedAt` /
 * `disputeReason` của chính báo cáo), là trạng thái mà cơ chế giữ `unresolvedSessions` sẵn có và hàng đợi tranh chấp của admin (GET /sessions/disputed -> POST /sessions/:id/resolve) đã hiểu. Không quyết gì khác: không phải đã giao,
 * không phải PT no-show, không đền. Giá trị của buổi ở lại pending của hợp đồng (payment-service giữ) và được tất toán MỘT lần theo phán quyết của admin (resolveDispute: COMPLETED -> DELIVERED,
 * CANCELLED / PT_NO_SHOW_CONFIRMED -> NOT_DELIVERED). Vì PT không còn trả lời được trên hợp đồng đã kết thúc nên admin là người giải quyết.
 *
 * Chạy dưới khoá hợp đồng trong settleContractTermination, trước khi đếm các buổi bị giữ. Idempotent; buổi mà trạng thái đã đổi trong lúc đó (PT đã trả lời) được đọc lại ở lượt sau.
 */
export async function holdUnansweredNoShowReports(contractId: string, ctx: HoldContext): Promise<number> {
  let held = 0;
  for (let pass = 0; pass <= MAX_SESSION_PASSES; pass++) {
    const open = await sessionRepository.findByContractInStatuses(contractId, [SessionStatus.PT_NO_SHOW_REPORTED]);
    if (open.length === 0) return held;
    if (pass === MAX_SESSION_PASSES) {
      throw new Error(`${open.length} PT no-show report(s) of contract ${contractId} kept changing state - could not hold them`);
    }
    for (const session of open) {
      const won = await sessionRepository.transitionStatus(session.id, [SessionStatus.PT_NO_SHOW_REPORTED], SessionStatus.DISPUTED, {
        disputeType: SessionDisputeType.PT_NO_SHOW_CLAIM,
        ptNotes: "Hợp đồng đã kết thúc khi huấn luyện viên chưa phản hồi báo cáo vắng mặt - chờ quản trị viên phân xử",
        ...(session.disputedAt ? {} : { disputedAt: new Date() }),
      });
      if (!won) continue;
      held++;
      if (session.sessionMode === SessionMode.ONLINE) endOpenRoomCall(session.id, "contract_ended");
      await auditService.record({
        actorUserId: ctx.actorUserId,
        action: SESSION_NO_SHOW_REPORT_HELD,
        entityType: AuditEntityType.SESSION,
        entityId: session.id,
        metadata: {
          seq: ctx.seq == null ? null : ctx.seq.toString(),
          contractId,
          terminationReason: ctx.terminationReason ?? null,
          statusBefore: SessionStatus.PT_NO_SHOW_REPORTED,
          statusAfter: SessionStatus.DISPUTED,
          decision: "HELD_FOR_ADMIN_RULING",
        } as any,
      });
      // Best-effort, not awaited: the lock is held, and a notice must never lengthen it.
      void notificationService
        .create({
          userId: session.clientUserId,
          text: "Hợp đồng đã kết thúc khi huấn luyện viên chưa phản hồi báo cáo vắng mặt của bạn. Phần tiền của buổi này được giữ lại cho đến khi quản trị viên phân xử.",
          eventType: "SESSION_DISPUTED",
          entityType: "SESSION",
          entityId: session.id,
          link: "/client/booking",
        })
        .catch(() => {});
    }
  }
  return held;
}

/**
 * Lý do hiển thị cho client ghi trên mọi buổi mà một lần kết thúc huỷ. `cancellationReason` của chính việc kết thúc (lý do khoá, câu chữ thoát của client) thắng khi bên gọi có truyền.
 */
export function sessionCallOffReasonFor(reason: string, supplied?: string): string {
  if (supplied && supplied.trim()) return supplied.trim();
  switch (reason) {
    case "CLIENT_CANCELLED":
      return "Hợp đồng đã được khách kết thúc; các buổi chưa diễn ra được huỷ, không tính vắng và không bị trừ.";
    case "PT_CANCELLED":
      return "Hợp đồng đã được huấn luyện viên kết thúc; các buổi chưa diễn ra được huỷ, không tính vắng và không bị trừ.";
    case "MUTUAL":
      return "Hợp đồng được kết thúc theo thoả thuận; các buổi chưa diễn ra được huỷ, không tính vắng và không bị trừ.";
    case "EXPIRED":
      return "Hợp đồng đã hết hạn; các buổi chưa diễn ra được huỷ, không tính vắng và không bị trừ.";
    case "COMPLETED":
      return "Hợp đồng đã hoàn tất; các buổi chưa diễn ra được huỷ, không tính vắng và không bị trừ.";
    case "PT_REPEATED_NO_SHOW":
      return "Hợp đồng được kết thúc vì huấn luyện viên vắng nhiều lần; các buổi chưa diễn ra được huỷ, không bị trừ.";
    case "PT_BANNED":
    case "SERVICE_DISCONTINUED_BY_PLATFORM": // D49: the same neutral wording - nobody is blamed
      return "Hợp đồng được kết thúc do huấn luyện viên ngừng hoạt động; các buổi chưa diễn ra được huỷ, không bị trừ.";
    case "CLIENT_EXIT_DUE_TO_PT_RESTRICTION":
      return "Hợp đồng được kết thúc theo yêu cầu của bạn vì huấn luyện viên đang tạm ngưng hoạt động; các buổi chưa diễn ra được huỷ, không bị trừ.";
    default:
      return "Hợp đồng đã kết thúc; các buổi chưa diễn ra được huỷ, không tính vắng và không bị trừ.";
  }
}
