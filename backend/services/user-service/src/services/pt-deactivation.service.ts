import { logger } from "@gym-coach/shared";
import { AuditEntityType, ContractStatus, PtRestrictionEndKind, PtRestrictionReasonCategory, PtRestrictionScope, PtRestrictionType, SessionStatus } from "../generated/prisma";
import { prisma } from "../repositories/profile.repository";
import { notificationService } from "./notification.service";
import { auditService, SYSTEM_ACTOR } from "./audit.service";
import { settleContractTermination } from "./contract-payout.service";
import { callOffOpenSessions, NOT_STARTED_SESSION_STATUSES } from "./contract-session-closure";
import { getRemainingEntitlements } from "./contract.service";
import { closeEpisode, lockPt, openEpisode, syncPtSuspendedFlag } from "./pt-restriction.service";
import { ptTxOptions } from "./contract-lock";

/**
 * Các trạng thái hợp đồng còn nợ client điều gì đó: những cái phải được gỡ khi PT không còn phục vụ được. COMPLETED / EXPIRED / CANCELLED / REJECTED đã tất toán nên để yên.
 */
export const BLOCKING_CONTRACT_STATUSES: ContractStatus[] = [
  ContractStatus.PENDING_REVIEW,
  ContractStatus.PENDING_SIGNATURE,
  ContractStatus.PENDING_PAYMENT,
  ContractStatus.ACTIVE,
];

/**
 * Các buổi chưa được giao nên phải huỷ.
 *
 * PT_NO_SHOW_REPORTED nằm trong tập này: client báo PT không tới và PT phải trả lời, nhưng PT bị khoá không đăng nhập để trả lời được, không gì làm trạng thái đó hết hạn, và màn tranh chấp của admin chỉ nhận DISPUTED,
 * nên buổi từng treo mãi. Nó bị huỷ y như các buổi khác mà luồng gỡ huỷ: giữ hạn mức (không tiêu), không đền, không đánh dấu ptAtFault: PT không bị phạt vì một báo cáo mà không ai kịp trả lời, và client không thiệt
 * vì toàn bộ giá trị chưa dùng của hợp đồng (kể cả buổi này) được hoàn đầy đủ ngay sau đó bởi việc kết thúc SERVICE_DISCONTINUED_BY_PLATFORM. Báo cáo vẫn nằm trên dòng (disputeReason / disputedAt)
 * và dòng audit ghi rằng nó được đóng mà chưa được phân xử.
 */
/**
 * PENDING_CLIENT_CONFIRMATION và DISPUTED KHÔNG còn nằm trong tập này. Buổi mà PT đã báo là đã giao (client chưa trả lời), hoặc client đã tranh chấp, không phải "chưa giao": lệnh cấm không được huỷ nó và hoàn giá trị của nó.
 * Nó giữ trạng thái, việc kết thúc GIỮ giá trị của nó (settleContractTermination tính nó cho mọi lý do), và việc client xác nhận / auto-confirm / phán quyết admin tất toán nó một lần, sau đó.
 */
const FUTURE_SESSION_STATUSES: SessionStatus[] = NOT_STARTED_SESSION_STATUSES;

const DEFAULT_LOCK_REASON = "Tài khoản huấn luyện viên bị khoá";

/** Luồng gỡ đọc lại các hợp đồng đang mở của PT chừng này lần, để bắt cái mà một khoản thanh toán đã kích hoạt trong lúc đó. */
const MAX_UNWIND_PASSES = 3;

export type PtLockAction = "DEACTIVATE" | "REACTIVATE";

/** Một lệnh khoá/mở khoá do auth-service chuyển tiếp. `seq` là số thứ tự bền vững của từng lệnh bên auth-service. */
export interface PtLockCommand {
  ptUserId: string;
  adminId: string;
  /** What the admin typed; null when the client sent none (the mobile admin screen does not yet). */
  reason: string | null;
  seq: bigint;
}

/**
 * Điều xảy ra với một lệnh khi nó tới profile:
 *  APPLIED   - mới hơn mọi thứ đã thấy, đã đổi cờ.
 *  DUPLICATE - mới hơn mọi thứ đã thấy nhưng PT đã ở đúng trạng thái đó: không đổi trạng thái.
 *  RETRY     - chính lệnh đã áp dụng (cùng seq) tới lần nữa: đi tiếp / no-op.
 *  STALE     - một lệnh còn mới hơn đã được áp dụng: lệnh này không bao giờ được chạy.
 *  NO_PROFILE- PT không có dòng profile; không có gì để xếp thứ tự.
 */
export type PtLockClaim = "APPLIED" | "DUPLICATE" | "RETRY" | "STALE" | "NO_PROFILE";

export interface ContractRefundOutcome {
  contractId: string;
  clientUserId: string;
  /**
   * Xong:      REFUNDED · CANCELLED_NO_REFUND · ALREADY_ENDED (bên khác đã kết thúc nó).
   * Chưa xong (hợp đồng vẫn ở trạng thái chặn và relay sẽ gọi lại): FAILED · NOT_ATTEMPTED_SUPERSEDED (lệnh khoá bị một lệnh sau thay thế giữa chừng).
   */
  status: "REFUNDED" | "CANCELLED_NO_REFUND" | "ALREADY_ENDED" | "FAILED" | "NOT_ATTEMPTED_SUPERSEDED";
  refundAmount: number;
  unusedSessions: number;
  cancelledSessions: number;
  reason?: string;
}

const DONE_OUTCOMES: ContractRefundOutcome["status"][] = ["REFUNDED", "CANCELLED_NO_REFUND", "ALREADY_ENDED"];

export interface DeactivationResult {
  outcomes: ContractRefundOutcome[];
  suspended: boolean;
  /** The command was superseded (before or during the run): it did, and will do, nothing more. */
  stale: boolean;
  /** Every unit of work is done. The caller may only treat the command as settled when this is true. */
  complete: boolean;
}

export interface UnwindContext {
  adminId: string;
  seq: bigint | null;
  /** Audit action for each called-off session; the lock unwind's default when absent. */
  sessionAuditAction?: string;
  /** Metadata audit thêm cho mỗi buổi bị huỷ (vd đợt hạn chế mà lần thoát của client nói tới). */
  sessionAuditExtra?: Record<string, string>;
  /** Các buổi mở nào sẽ bị huỷ; luồng gỡ khi khoá huỷ toàn bộ FUTURE_SESSION_STATUSES (mặc định). */
  statuses?: SessionStatus[];
}

export const ptDeactivationService = {
  /** Contracts that block a PT from being wound down (shared by suspension and resignation). */
  async findBlockingContracts(ptUserId: string) {
    return prisma.contract.findMany({
      where: { ptUserId, status: { in: BLOCKING_CONTRACT_STATUSES } },
      orderBy: { createdAt: "desc" },
    });
  },

  /**
   * Xếp thứ tự một lệnh khoá/mở khoá so với các lệnh đã áp dụng cho PT này.
   *
   * MỘT lệnh UPDATE ... WHERE nguyên tử quyết định, dựa trên số thứ tự mà auth-service gán khi ghi lệnh, không dựa trên thứ tự các request tình cờ tới:
   *   · khoá     áp dụng khi seq đã lưu là null hoặc <= seq của nó (<= để cùng một lệnh thử lại được);
   *   · mở khoá  áp dụng khi seq đã lưu là null hoặc <  seq của nó (lặp lại một lệnh mở khoá đã áp dụng là no-op).
   * Lệnh khớp 0 dòng là cũ hơn thứ đã áp dụng và là STALE: khoá -> mở khoá -> một lệnh khoá tới muộn hoặc thử lại không thể khoá PT lần nữa.
   */
  async claimLockCommand(action: PtLockAction, cmd: PtLockCommand): Promise<PtLockClaim> {
    const suspend = action === "DEACTIVATE";
    const at = new Date();

    // Một transaction dưới khoá của PT: việc claim seq, bản ghi hạn chế (lịch sử) và cờ phản chiếu đổi cùng nhau hoặc không đổi. Luồng này (khoá tài khoản của auth-service) chỉ mở / đóng đợt PERMANENT_BAN:
    // mở khoá không bao giờ gỡ một lần tạm đình chỉ, và lệnh khoá gặp một lần tạm đình chỉ đang hoạt động thì CHUYỂN ĐỔI nó (đợt tạm thời đóng tại thời điểm này, đợt vĩnh viễn mở) trước khi luồng gỡ bên dưới chạy.
    const decided = await prisma.$transaction(async (tx) => {
      await lockPt(tx, cmd.ptUserId);
      const before = await tx.userProfile.findUnique({
        where: { userId: cmd.ptUserId },
        select: { ptSuspended: true, ptLockSeq: true },
      });
      if (!before) return { claim: "NO_PROFILE" as PtLockClaim, before: null, hadBan: false, converted: false };

      const { count } = await tx.userProfile.updateMany({
        where: {
          userId: cmd.ptUserId,
          OR: [{ ptLockSeq: null }, { ptLockSeq: suspend ? { lte: cmd.seq } : { lt: cmd.seq } }],
        },
        data: { ptLockSeq: cmd.seq },
      });
      if (count === 0) {
        const now = await tx.userProfile.findUnique({ where: { userId: cmd.ptUserId }, select: { ptLockSeq: true } });
        return { claim: (now?.ptLockSeq === cmd.seq ? "RETRY" : "STALE") as PtLockClaim, before, hadBan: false, converted: false };
      }

      // Lệnh là cái mới nhất đã thấy: đưa bản ghi hạn chế khớp với nó. Chỉ phạm vi TÀI KHOẢN: hạn chế trên một hợp đồng không phải lệnh cấm cũng không phải đình chỉ PT.
      const active = await tx.ptRestriction.findFirst({
        where: { ptUserId: cmd.ptUserId, endedAt: null, scope: PtRestrictionScope.ACCOUNT },
      });
      // A flag set with no row at all is a legacy lock (before the history existed): it counts as a ban.
      const hadBan = active ? active.type === PtRestrictionType.PERMANENT_BAN : before.ptSuspended;
      let converted = false;
      if (suspend) {
        if (active?.type === PtRestrictionType.TEMPORARY_SUSPENSION) {
          await closeEpisode(tx, active, {
            at,
            by: cmd.adminId,
            reason: cmd.reason,
            kind: PtRestrictionEndKind.CONVERTED_TO_PERMANENT,
          });
          converted = true;
        }
        if (active?.type !== PtRestrictionType.PERMANENT_BAN) {
          // Lệnh cấm thay thế mọi hạn chế trên từng hợp đồng: chúng đóng ở đây (luồng gỡ bên dưới kết thúc các hợp đồng).
          const ownEpisodes = await tx.ptRestriction.findMany({
            where: { ptUserId: cmd.ptUserId, endedAt: null, scope: PtRestrictionScope.CONTRACT },
          });
          for (const own of ownEpisodes) {
            await closeEpisode(tx, own, { at, by: cmd.adminId, reason: cmd.reason, kind: PtRestrictionEndKind.CONVERTED_TO_PERMANENT });
          }
          await openEpisode(tx, {
            ptUserId: cmd.ptUserId,
            type: PtRestrictionType.PERMANENT_BAN,
            reasonCategory: PtRestrictionReasonCategory.UNSPECIFIED,
            reasonText: cmd.reason,
            imposedBy: cmd.adminId,
            startedAt: at,
            lockSeq: cmd.seq,
          });
        }
      } else if (active?.type === PtRestrictionType.PERMANENT_BAN) {
        await closeEpisode(tx, active, { at, by: cmd.adminId, reason: cmd.reason, kind: PtRestrictionEndKind.LIFTED });
      }
      await syncPtSuspendedFlag(tx, cmd.ptUserId);

      const claim: PtLockClaim =
        before.ptLockSeq === cmd.seq ? "RETRY" : hadBan === suspend ? "DUPLICATE" : "APPLIED";
      return { claim, before, hadBan, converted };
    }, ptTxOptions());
    const { claim, before } = decided;
    if (claim === "NO_PROFILE" || !before) return "NO_PROFILE";

    if (claim === "APPLIED" || claim === "DUPLICATE") {
      await auditService.record({
        actorUserId: cmd.adminId,
        action: suspend ? "PT_LOCKED" : "PT_UNLOCKED",
        entityType: AuditEntityType.PT_PROFILE,
        entityId: cmd.ptUserId,
        metadata: {
          seq: cmd.seq.toString(),
          reason: cmd.reason,
          previousSuspended: decided.hadBan,
          convertedFromTemporarySuspension: decided.converted,
          previousSeq: before.ptLockSeq == null ? null : before.ptLockSeq.toString(),
          noop: claim === "DUPLICATE",
        },
      });
    } else if (claim === "STALE") {
      const now = await prisma.userProfile.findUnique({ where: { userId: cmd.ptUserId }, select: { ptLockSeq: true } });
      logger.warn(
        `[PTDeactivation] ignoring stale ${action} seq=${cmd.seq} for pt=${cmd.ptUserId} (already at seq=${now?.ptLockSeq})`,
      );
      await auditService.record({
        actorUserId: cmd.adminId,
        action: "PT_LOCK_COMMAND_IGNORED_STALE",
        entityType: AuditEntityType.PT_PROFILE,
        entityId: cmd.ptUserId,
        metadata: {
          command: action,
          seq: cmd.seq.toString(),
          appliedSeq: now?.ptLockSeq == null ? null : now.ptLockSeq.toString(),
          reason: cmd.reason,
        },
      });
    }
    return claim;
  },

  /** True while `seq` is still the command that owns this PT's lock state (and the PT is still locked). */
  async isLockCurrent(ptUserId: string, seq: bigint): Promise<boolean> {
    const profile = await prisma.userProfile.findUnique({
      where: { userId: ptUserId },
      select: { ptSuspended: true, ptLockSeq: true },
    });
    return !profile || (profile.ptSuspended && profile.ptLockSeq === seq);
  },

  /**
   * Gỡ mọi hợp đồng đang mở của một PT có tài khoản đang bị khoá: huỷ các buổi sẽ không bao giờ diễn ra, tất toán tiền của hợp đồng và đánh dấu PT bị ẩn khỏi khám phá.
   *
   * Mỗi hợp đồng là một đơn vị riêng với kết quả được ghi riêng (response, cộng một dòng AuditLog cho mỗi hợp đồng). Đơn vị thất bại KHÔNG bị nuốt thành thành công: `complete` giữ false, hợp đồng giữ trạng thái mở
   * ("cần xử lý" == vẫn trong BLOCKING_CONTRACT_STATUSES), route trả lỗi, auth-service giữ lệnh ở FAILED và sweep của nó gọi lại. Mọi bước đều an toàn khi lặp lại: cờ PT là CAS trên seq của lệnh, danh sách đơn vị được suy lại từ
   * trạng thái của chính các hợp đồng, việc huỷ buổi và việc ghi trạng thái hợp đồng là các update có điều kiện, và lời gọi tiền mang `CONTRACT_TERMINATE:<contractId>`.
   */
  async deactivatePT(cmd: PtLockCommand): Promise<DeactivationResult> {
    // Ẩn khỏi khám phá trước (và giữ chỗ của lệnh trong thứ tự): không client mới nào được đặt một PT đang trên đường ra đi khi luồng gỡ còn đang chạy.
    const claim = await this.claimLockCommand("DEACTIVATE", cmd);
    if (claim === "STALE") return { outcomes: [], suspended: false, stale: true, complete: true };

    const reason = cmd.reason?.trim() || DEFAULT_LOCK_REASON;
    const ctx: UnwindContext = { adminId: cmd.adminId, seq: cmd.seq };
    const outcomes: ContractRefundOutcome[] = [];
    const attempted = new Set<string>();
    let superseded = false;

    for (let pass = 0; pass < MAX_UNWIND_PASSES && !superseded; pass++) {
      // Đọc lại ở mỗi lượt: một khoản thanh toán có thể kích hoạt hợp đồng PENDING_PAYMENT giữa chừng, và hợp đồng đã thất bại sớm hơn trong LẦN CHẠY NÀY được để cho lần thử lại của relay, không bị dồn dập ở đây.
      const contracts = (await this.findBlockingContracts(cmd.ptUserId)).filter((c) => !attempted.has(c.id));
      if (contracts.length === 0) break;

      for (const contract of contracts) {
        attempted.add(contract.id);
        if (claim !== "NO_PROFILE" && !(await this.isLockCurrent(cmd.ptUserId, cmd.seq))) {
          // An unlock (or a later lock) took over while we were working: it owns the PT now.
          superseded = true;
        }
        if (superseded) {
          outcomes.push(this.notDone(contract, "NOT_ATTEMPTED_SUPERSEDED", "lock superseded by a later command"));
          continue;
        }
        try {
          outcomes.push(await this.unwindContract(contract, reason, ctx));
        } catch (err) {
          outcomes.push(await this.recordUnwindFailure(contract, err as Error, ctx));
        }
      }
    }

    const complete = superseded || outcomes.every((o) => DONE_OUTCOMES.includes(o.status));
    logger.info(
      `[PTDeactivation] pt=${cmd.ptUserId} seq=${cmd.seq} contracts=${outcomes.length} refunded=${outcomes.filter((o) => o.status === "REFUNDED").length} failed=${outcomes.filter((o) => o.status === "FAILED").length} superseded=${superseded} complete=${complete}`,
    );
    return { outcomes, suspended: claim !== "NO_PROFILE", stale: superseded, complete };
  },

  /**
   * Gỡ chặn khám phá/đặt lịch, nếu lệnh mở khoá này mới hơn thứ đã áp dụng. Hợp đồng KHÔNG được khôi phục. Mở khoá lặp lại là no-op; lệnh mở khoá cũ hơn lệnh đã áp dụng gần nhất là stale và không đổi gì.
   */
  async reactivatePT(cmd: PtLockCommand): Promise<{ reactivated: boolean; stale: boolean; duplicate: boolean }> {
    const claim = await this.claimLockCommand("REACTIVATE", cmd);
    return {
      reactivated: claim === "APPLIED" || claim === "DUPLICATE" || claim === "RETRY",
      stale: claim === "STALE",
      duplicate: claim === "DUPLICATE" || claim === "RETRY",
    };
  },

  async unwindContract(
    contract: {
      id: string;
      clientUserId: string;
      ptUserId: string;
      totalSessions: number;
      usedSessions: number;
      compensatedSessions: number;
    },
    reason: string,
    ctx: UnwindContext = { adminId: SYSTEM_ACTOR, seq: null },
  ): Promise<ContractRefundOutcome> {
    // 1. Huỷ mọi thứ chưa giao. Làm TRƯỚC bước tiền/trạng thái có chủ đích: nếu bên dưới có gì lỗi thì hợp đồng vẫn mở và lần thử lại tìm thấy nó; làm ngược lại thì hợp đồng đã CANCELLED sẽ không bao giờ được nhặt lại và các buổi của nó treo mãi.
    const cancelledSessions = await this.cancelOpenSessions(contract, reason, ctx);

    // 2. Settle the contract's money through the exact same formula and idempotency key every
    // other termination path in the system uses (P0 cluster A2). This file used to run its own
    // prorated-refund formula (which ignored compensatedSessions, disagreeing with
    // contract-money.ts) and call payment-service's raw transaction refund with a fresh random
    // idempotency key on every attempt — so a retried deactivation call (the auth-service relay
    // explicitly documents retrying as safe) would refund the same contract a second time.
    // settleContractTermination is the one shared path: stable `CONTRACT_TERMINATE:<contractId>`
    // key, compensatedSessions accounted for, and a status write that is guarded on the status it
    // read — so a payment that activates the contract meanwhile is refunded through the ledger,
    // not stranded. The client-facing "Lý do" text is written in the same guarded UPDATE.
    // D49: the platform ends the service - NOT "PT fault" (PT_BANNED was a fault reason in the holdback formula and is retired for new endings).
    const settled = await settleContractTermination(contract.id, "SERVICE_DISCONTINUED_BY_PLATFORM", {
      cancelledBy: SYSTEM_ACTOR,
      cancellationReason: reason,
    }, {}); // NB-01: explicit empty hooks - this path sends its own client notice below, so the registry's platform-ending notice must not double it
    if (!settled) throw new Error(`Contract ${contract.id} no longer exists`);

    const unusedSessions = getRemainingEntitlements(settled.contract);
    const base = { contractId: contract.id, clientUserId: contract.clientUserId, unusedSessions, cancelledSessions };
    const refundAmount = Number(settled.result?.refund ?? 0);

    let outcome: ContractRefundOutcome;
    if (!settled.statusWritten) {
      // Someone else had already ended the contract (and its money was replayed, not repeated).
      outcome = {
        ...base,
        status: "ALREADY_ENDED",
        refundAmount,
        reason: `contract was already ${settled.contract.status}`,
      };
    } else if (settled.result === null) {
      // Never paid — no money to move.
      await this.notifyClient(
        contract.clientUserId,
        contract.id,
        "Hợp đồng đã bị huỷ do huấn luyện viên ngừng hoạt động. Không có khoản hoàn tiền (chưa ghi nhận thanh toán).",
      );
      outcome = { ...base, status: "CANCELLED_NO_REFUND", refundAmount: 0 };
    } else {
      await this.notifyClient(
        contract.clientUserId,
        contract.id,
        refundAmount > 0
          ? `Hợp đồng đã bị huỷ do huấn luyện viên ngừng hoạt động. Bạn được hoàn ${refundAmount.toLocaleString("vi-VN")}đ cho ${unusedSessions} buổi chưa sử dụng.`
          : "Hợp đồng đã bị huỷ do huấn luyện viên ngừng hoạt động. Không có khoản hoàn tiền.",
      );
      outcome = { ...base, status: refundAmount > 0 ? "REFUNDED" : "CANCELLED_NO_REFUND", refundAmount };
    }

    await auditService.record({
      actorUserId: ctx.adminId,
      action: "PT_LOCK_CONTRACT_UNWOUND",
      entityType: AuditEntityType.CONTRACT,
      entityId: contract.id,
      metadata: {
        seq: ctx.seq == null ? null : ctx.seq.toString(),
        outcome: outcome.status,
        refundAmount: outcome.refundAmount,
        unusedSessions,
        cancelledSessions,
        statusBefore: settled.contract.status,
        reason,
      },
    });
    return outcome;
  },

  /**
   * Huỷ các buổi chưa giao của một hợp đồng, từng buổi một, mỗi buổi bằng compare-and-swap trên trạng thái nó được đọc: buổi đã đi tiếp trong lúc đó (client đã xác nhận, PT đã báo) không bao giờ bị ghi đè mù quáng; nó được đọc lại ở lượt sau.
   * Ném lỗi nếu sau lượt cuối vẫn còn buổi mở, để hợp đồng vẫn "cần xử lý".
   *
   * `cancelledBy` là SYSTEM, không bao giờ id của PT: việc khoá không phải là PT huỷ buổi.
   */
  async cancelOpenSessions(
    contract: { id: string },
    reason: string,
    ctx: UnwindContext = { adminId: SYSTEM_ACTOR, seq: null },
  ): Promise<number> {
    // Routine thật nằm trong contract-session-closure.ts: mọi lần kết thúc hợp đồng dùng nó; hàm bọc này chỉ mang hành động audit riêng của luồng gỡ và tập trạng thái mặc định rộng hơn.
    return callOffOpenSessions(contract.id, reason, {
      actorUserId: ctx.adminId,
      seq: ctx.seq,
      auditAction: ctx.sessionAuditAction ?? "SESSION_CANCELLED_PT_LOCK",
      auditExtra: ctx.sessionAuditExtra,
      statuses: ctx.statuses ?? FUTURE_SESSION_STATUSES,
    });
  },

  /** A failed unit: logged, audited, the admin told once per (contract, command), and returned as FAILED. */
  async recordUnwindFailure(
    contract: { id: string; clientUserId: string },
    err: Error,
    ctx: UnwindContext,
  ): Promise<ContractRefundOutcome> {
    logger.error({
      error: "Failed to unwind contract during PT deactivation",
      contractId: contract.id,
      message: err.message,
    });
    const seqText = ctx.seq == null ? null : ctx.seq.toString();
    // Relay thử lại mỗi vài phút tới khi hợp đồng xong: báo admin về một thất bại cụ thể một lần cho mỗi lệnh, không phải ở mỗi lần thử lại.
    const alreadyReported =
      seqText === null
        ? 0
        : await prisma.auditLog
            .count({
              where: {
                entityType: AuditEntityType.CONTRACT,
                entityId: contract.id,
                action: "PT_LOCK_CONTRACT_UNWIND_FAILED",
                metadata: { path: ["seq"], equals: seqText },
              },
            })
            .catch(() => 0);
    await auditService.record({
      actorUserId: ctx.adminId,
      action: "PT_LOCK_CONTRACT_UNWIND_FAILED",
      entityType: AuditEntityType.CONTRACT,
      entityId: contract.id,
      metadata: { seq: seqText, error: err.message },
    });
    if (alreadyReported === 0) {
      await notificationService
        .create({
          userId: ctx.adminId,
          text: `Chấm dứt hợp đồng ${contract.id.slice(0, 8)} khi khoá huấn luyện viên thất bại — hệ thống sẽ tự thử lại; nếu vẫn lỗi cần kiểm tra thủ công.`,
          eventType: "REFUND_NEEDS_MANUAL_SETTLEMENT",
          entityType: "CONTRACT",
          entityId: contract.id,
          link: "/admin/dashboard",
        })
        .catch(() => {});
    }
    // Một lần kết thúc đã ghi nhưng chưa xác nhận (CONTRACT_ENDING) nói chung chung với client; báo cáo cho admin nêu tên điều payment-service thật sự trả lời.
    const cause = (err as { cause?: unknown }).cause;
    return this.notDone(contract, "FAILED", cause instanceof Error ? `${err.message} [${cause.message}]` : err.message);
  },

  notDone(
    contract: { id: string; clientUserId: string },
    status: "FAILED" | "NOT_ATTEMPTED_SUPERSEDED",
    reason: string,
  ): ContractRefundOutcome {
    return {
      contractId: contract.id,
      clientUserId: contract.clientUserId,
      status,
      refundAmount: 0,
      unusedSessions: 0,
      cancelledSessions: 0,
      reason,
    };
  },

  async notifyClient(userId: string, contractId: string, text: string) {
    await notificationService
      .create({
        userId,
        text,
        eventType: "CONTRACT_CANCELLED_PT_DEACTIVATED",
        entityType: "CONTRACT",
        entityId: contractId,
        link: "/client/contracts",
      })
      .catch(() => {});
  },
};
