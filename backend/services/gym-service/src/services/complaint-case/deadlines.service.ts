import { logger } from '@gym-coach/shared';
import { prisma } from '../../repositories/prisma';
import { userClient } from '../../clients/user.client';
import { authClient } from '../../clients/auth.client';
import { gymCaseEnabled } from './flags';
import { notifyParty, lockCase, toJson, type Actor } from './case.service';
import { deadlineDueAt, slaOf, TERMINAL_STATUSES, type CaseStatus, type DeadlineKind } from './rules';

/**
 * A1 (chủ dự án duyệt) cho case của gym — SLA và hạn phản hồi của các bên. KHÔNG gì ở đây phán quyết, hoàn tiền hay
 * giải phóng tiền:
 *   SLA      ngày lịch kể từ lần báo cáo đầu của khiếu nại: cảnh báo ở ngày 10, quá hạn ở ngày 14 -> case được gắn cờ (leo thang), admin được báo, mỗi mức một lần.
 *   hạn      72h cho phản hồi đầu, 48h cho mỗi vòng bổ sung, tính từ một thông báo trong app ĐÃ GIAO (gym_case_notices.delivered). Nếu thông báo không giao được thì không đồng hồ nào chạy và người điều tra được báo (sự kiện DEADLINE_NOT_STARTED).
 *   hết hạn  ghi NO_RESPONSE_RECORDED (sự kiện TRUNG TÍNH: không lỗi, không bằng chứng) và chỉ chuyển bước AWAITING_PARTIES -> ASSESSING.
 * Mọi lần ghi cần cờ fail-closed (các sweep trả về ngay khi cờ chưa có hiệu lực).
 */

const SYSTEM: Actor = { id: 'system', role: 'SYSTEM' };

/** Sau một request-more sang AWAITING_PARTIES: báo mỗi bên được hỏi và bắt đầu đồng hồ của nó từ thông báo đã giao. */
export async function startResponseDeadlines(actor: Actor, caseId: string, parties: Array<'MEMBER' | 'GYM'>) {
  const c = await prisma.gymComplaintCase.findUnique({ where: { id: caseId }, select: { id: true, gymId: true, reporterUserId: true } });
  if (!c) return;
  const gym = await prisma.gym.findUnique({ where: { id: c.gymId }, select: { ownerId: true } });
  for (const party of new Set(parties)) {
    const recipient = party === 'MEMBER' ? c.reporterUserId : gym?.ownerId;
    if (!recipient) continue;
    const text =
      party === 'MEMBER'
        ? 'Gymini cần bạn bổ sung thêm thông tin cho báo cáo vấn đề của bạn. Vui lòng mở báo cáo để xem chi tiết.'
        : 'Gymini cần chi nhánh của bạn giải trình hoặc cung cấp thêm bằng chứng cho một báo cáo vấn đề. Vui lòng mở báo cáo để xem chi tiết.';
    const notice = await notifyParty(c, recipient, party, text, 'GYM_COMPLAINT_CASE_MORE_INFO', 'MORE_INFO');
    if (!notice || !notice.delivered) {
      await prisma.gymCaseEvent.create({
        data: { caseId, actorUserId: actor.id, actorRole: actor.role, action: 'DEADLINE_NOT_STARTED', note: `${party}: thông báo trong ứng dụng chưa được ghi nhận nên chưa bắt đầu tính hạn`, payload: toJson({ party, reason: 'NOTICE_NOT_DELIVERED' }) },
      });
      continue;
    }
    const prior = await prisma.gymCaseDeadline.count({ where: { caseId, partyRole: party } });
    const kind: DeadlineKind = prior === 0 ? 'FIRST_RESPONSE' : 'SUPPLEMENT_ROUND';
    // hạn còn MỞ của bên này được giữ (đồng hồ không bị khởi động lại bởi yêu cầu thứ hai)
    const open = await prisma.gymCaseDeadline.findFirst({ where: { caseId, partyRole: party, status: 'OPEN' } });
    if (open) continue;
    const row = await prisma.gymCaseDeadline.create({
      data: { caseId, kind, partyRole: party, recipientUserId: recipient, noticeId: notice.id, startsAt: notice.createdAt, dueAt: deadlineDueAt(notice.createdAt, kind) },
    });
    await prisma.gymCaseEvent.create({
      data: { caseId, actorUserId: actor.id, actorRole: actor.role, action: 'DEADLINE_STARTED', note: `${party} ${kind}`, payload: toJson({ party, kind, dueAt: row.dueAt, noticeId: notice.id }) },
    });
  }
}

/** true = tài khoản bị khóa, false = dùng được, null = KHÔNG BIẾT (auth-service không liên lạc được / không thấy user): trạng thái không biết thì không đổi gì (không bao giờ tạm dừng, không bao giờ hết hạn). */
export type AccountLockLookup = (userId: string) => Promise<boolean | null>;
const httpLockLookup: AccountLockLookup = async (userId) => {
  try {
    const u: any = await authClient.getUser(userId); // the same signal user-service uses: auth-service's isActive=false
    if (!u) return null;
    return u.isActive === false || u.isLocked === true || u.locked === true;
  } catch {
    return null;
  }
};
let lockLookup: AccountLockLookup = httpLockLookup;
/** ĐIỂM CẮM CHO TEST (không truyền gì để khôi phục lần tra thật). */
export function setAccountLockLookupForTests(fn?: AccountLockLookup): void {
  lockLookup = fn ?? httpLockLookup;
}

/** Thời điểm một hạn thật sự hết: hạn đến cộng mọi giây đã tạm dừng (một lần tạm dừng còn đang chạy không được tính: trong lúc đó nó không bao giờ hết). */
export const effectiveDueAt = (d: { dueAt: Date; pausedSeconds: number }): Date => new Date(d.dueAt.getTime() + d.pausedSeconds * 1000);

/**
 * Duyệt mọi hạn đang MỞ. E4 (chủ dự án duyệt): đồng hồ TẠM DỪNG khi tài khoản auth-service của bên đó bị khóa
 * (isActive=false) và CHẠY TIẾP khi mở khóa, mỗi thay đổi đều được audit (DEADLINE_PAUSED / DEADLINE_RESUMED);
 * auth-service không trả lời được thì KHÔNG đổi gì (fail-safe: không tạm dừng, không hết hạn). Chỉ khi đó một hạn đến
 * hạn mới hết: sự kiện trung tính NO_RESPONSE_RECORDED + bước chuyển, không bao giờ là phán quyết.
 */
export async function runCaseDeadlineSweep(now: Date = new Date()): Promise<{ expired: number; stepMoved: number; paused: number; resumed: number; unknown: number }> {
  const out = { expired: 0, stepMoved: 0, paused: 0, resumed: 0, unknown: 0 };
  if (!gymCaseEnabled()) return out;
  const open = await prisma.gymCaseDeadline.findMany({ where: { status: 'OPEN' }, orderBy: { dueAt: 'asc' }, take: 500 });
  for (const d of open) {
    try {
      const locked = await lockLookup(d.recipientUserId);
      if (locked === null) {
        out.unknown++;
        continue; // unknown lock state: neither pause nor expire
      }
      let cur = d;
      if (locked) {
        if (!d.pausedAt) {
          const flipped = await prisma.$transaction(async (tx) => {
            await lockCase(tx, d.caseId);
            const r = await tx.gymCaseDeadline.updateMany({ where: { id: d.id, status: 'OPEN', pausedAt: null }, data: { pausedAt: now } });
            if (r.count === 1) {
              await tx.gymCaseEvent.create({ data: { caseId: d.caseId, actorUserId: SYSTEM.id, actorRole: SYSTEM.role, action: 'DEADLINE_PAUSED', note: `${d.partyRole} ${d.kind}: tài khoản đang bị khóa nên tạm dừng đồng hồ`, payload: toJson({ deadlineId: d.id, party: d.partyRole, pausedAt: now }) } });
            }
            return r.count === 1;
          });
          if (flipped) out.paused++;
        }
        continue; // a paused clock never expires
      }
      if (d.pausedAt) {
        const added = Math.max(0, Math.floor((now.getTime() - d.pausedAt.getTime()) / 1000));
        const resumed = await prisma.$transaction(async (tx) => {
          await lockCase(tx, d.caseId);
          const r = await tx.gymCaseDeadline.updateMany({ where: { id: d.id, status: 'OPEN', pausedAt: d.pausedAt }, data: { pausedAt: null, pausedSeconds: { increment: added } } });
          if (r.count === 1) {
            await tx.gymCaseEvent.create({ data: { caseId: d.caseId, actorUserId: SYSTEM.id, actorRole: SYSTEM.role, action: 'DEADLINE_RESUMED', note: `${d.partyRole} ${d.kind}: tài khoản đã mở khóa, đồng hồ chạy tiếp (đã tạm dừng ${added} giây)`, payload: toJson({ deadlineId: d.id, party: d.partyRole, pausedSeconds: added }) } });
          }
          return r.count === 1;
        });
        if (resumed) {
          out.resumed++;
          cur = await prisma.gymCaseDeadline.findUniqueOrThrow({ where: { id: d.id } });
        } else continue;
      }
      if (now.getTime() < effectiveDueAt(cur).getTime()) continue;
      await prisma.$transaction(
        async (tx) => {
          const c = await lockCase(tx, d.caseId);
          const r = await tx.gymCaseDeadline.updateMany({ where: { id: d.id, status: 'OPEN', pausedAt: null }, data: { status: 'EXPIRED', resolvedAt: now } });
          if (r.count !== 1) return; // met, paused or expired by someone else in the meantime
          out.expired++;
          const dl = await tx.gymCaseDeadline.findUniqueOrThrow({ where: { id: d.id } });
          await tx.gymCaseEvent.create({
            data: {
              caseId: c.id,
              actorUserId: SYSTEM.id,
              actorRole: SYSTEM.role,
              action: 'NO_RESPONSE_RECORDED',
              note: `${dl.partyRole} ${dl.kind}: hết hạn, ghi nhận trung tính (không suy ra lỗi của bên nào)`,
              payload: toJson({ party: dl.partyRole, kind: dl.kind, dueAt: dl.dueAt, pausedSeconds: dl.pausedSeconds }),
            },
          });
          const stillOpen = await tx.gymCaseDeadline.count({ where: { caseId: c.id, status: 'OPEN' } });
          if (c.status === 'AWAITING_PARTIES' && stillOpen === 0) {
            const m = await tx.gymComplaintCase.updateMany({ where: { id: c.id, version: c.version, status: 'AWAITING_PARTIES' }, data: { status: 'ASSESSING', version: { increment: 1 } } });
            if (m.count === 1) {
              out.stepMoved++;
              await tx.gymCaseEvent.create({ data: { caseId: c.id, actorUserId: SYSTEM.id, actorRole: SYSTEM.role, action: 'TRANSITION', fromStatus: 'AWAITING_PARTIES', toStatus: 'ASSESSING', note: 'hết hạn phản hồi: chỉ chuyển bước, không kết luận' } });
            }
          }
        },
        { timeout: 20_000 },
      );
    } catch (e) {
      logger.error({ err: (e as Error).message, deadlineId: d.id }, '[GymCase] deadline sweep failed for one deadline');
    }
  }
  return out;
}

/** SLA: gắn cờ và báo admin, mỗi ngưỡng một lần. Không bao giờ phán quyết, hoàn tiền hay giải phóng gì. */
export async function runCaseSlaSweep(now: Date = new Date()): Promise<{ warned: number; escalated: number }> {
  if (!gymCaseEnabled()) return { warned: 0, escalated: 0 };
  let warned = 0;
  let escalated = 0;
  const open = await prisma.gymComplaintCase.findMany({
    where: { status: { notIn: TERMINAL_STATUSES as CaseStatus[] }, OR: [{ slaWarnedAt: null }, { slaOverdueAt: null }] },
    select: { id: true, complaint: { select: { createdAt: true } } },
    take: 200,
  });
  for (const row of open) {
    const sla = slaOf(row.complaint.createdAt, now);
    if (sla.state === 'OK') continue;
    try {
      const flag = await prisma.$transaction(async (tx) => {
        const c = await lockCase(tx, row.id);
        if (TERMINAL_STATUSES.includes(c.status as CaseStatus)) return null;
        let out: 'WARNING' | 'OVERDUE' | null = null;
        if (sla.state === 'OVERDUE' && !c.slaOverdueAt) {
          await tx.gymComplaintCase.update({ where: { id: c.id }, data: { slaOverdueAt: now, slaWarnedAt: c.slaWarnedAt ?? now, escalated: true, version: { increment: 1 } } });
          await tx.gymCaseEvent.create({ data: { caseId: c.id, actorUserId: SYSTEM.id, actorRole: SYSTEM.role, action: 'SLA_OVERDUE_ESCALATED', note: `quá hạn ${sla.ageDays} ngày lịch: chuyển cấp, không tự kết luận`, payload: toJson({ ageDays: sla.ageDays }) } });
          out = 'OVERDUE';
        } else if (sla.state === 'WARNING' && !c.slaWarnedAt) {
          await tx.gymComplaintCase.update({ where: { id: c.id }, data: { slaWarnedAt: now, version: { increment: 1 } } });
          await tx.gymCaseEvent.create({ data: { caseId: c.id, actorUserId: SYSTEM.id, actorRole: SYSTEM.role, action: 'SLA_WARNING', note: `đã ${sla.ageDays} ngày lịch`, payload: toJson({ ageDays: sla.ageDays }) } });
          out = 'WARNING';
        }
        return out;
      });
      if (!flag) continue;
      if (flag === 'OVERDUE') escalated++;
      else warned++;
      await userClient.notifyAdmins({
        id: `gym-case-sla-${flag.toLowerCase()}:${row.id}`,
        text: flag === 'OVERDUE' ? 'Một hồ sơ khiếu nại phòng gym đã quá hạn xử lý (14 ngày) và được chuyển cấp.' : 'Một hồ sơ khiếu nại phòng gym sắp quá hạn xử lý (đã 10 ngày).',
        eventType: flag === 'OVERDUE' ? 'GYM_COMPLAINT_CASE_SLA_OVERDUE' : 'GYM_COMPLAINT_CASE_SLA_WARNING',
        entityType: 'GYM_COMPLAINT_CASE',
        entityId: row.id,
      });
    } catch (e) {
      logger.error({ err: (e as Error).message, caseId: row.id }, '[GymCase] SLA sweep failed for one case');
    }
  }
  return { warned, escalated };
}

/** Bộ chạy định kỳ (server.ts). Mỗi nhịp là no-op khi cờ chưa có hiệu lực. */
export function startCaseSweeps(intervalMs = 10 * 60 * 1000): () => void {
  const timer = setInterval(() => {
    void runCaseDeadlineSweep().catch((e) => logger.error({ err: (e as Error).message }, '[GymCase] deadline sweep'));
    void runCaseSlaSweep().catch((e) => logger.error({ err: (e as Error).message }, '[GymCase] sla sweep'));
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
