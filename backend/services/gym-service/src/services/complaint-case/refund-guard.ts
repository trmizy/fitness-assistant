import { prisma } from '../../repositories/prisma';
import { caseError } from './errors';

/**
 * Q21 (chủ dự án): hoàn tiền độc lập của gym KHÔNG bị chặn. Chỉ khoản hoàn sẽ NÉ một Gym Case hoặc MÂU THUẪN với quyết
 * định đã duyệt mới bị từ chối (409, mã ổn định). Membership không có case, hoặc chỉ có case chưa từng tới quyết định
 * đã duyệt (REJECTED_INTAKE), được hoàn y như trước.
 *
 * Mọi "cửa" hoàn tiền của một membership (tìm trong code, 04/11):
 *   1. POST /admin/gym-memberships/:id/refund            -> membershipService.refundByAdmin   ĐƯỢC CHẶN ở đây.
 *   2. partnerService.terminate (chính sách PRORATED_REFUND) -> membershipService.refundByAdmin   ĐƯỢC CHẶN ở đây (cùng hàm; membership bị từ chối nằm trong `refundErrors` kèm mã và được xong qua case của nó).
 *   3. bên thực thi Case                                  -> membershipService.refundByAdmin   cửa ĐƯỢC PHÉP: chỉ khi có id của quyết định ĐÃ DUYỆT đang EXECUTING trên chính membership này.
 *   4. resolvePendingIssueByAdmin / lỗi kích hoạt         -> refundPendingIssue                KHÔNG chặn: chỉ membership PENDING_ISSUE (chưa từng kích hoạt), mà kết quả hoàn tiền không nhắm tới được (cần một membership ACTIVE).
 *   5. cancelByClient (mất phần chưa dùng) và sweep hết hạn -> giải phóng với refund 0          không phải hoàn tiền cho hội viên.
 *   6. payment-service POST /admin/payments/:id/refund -> gym POST /internal/gym-memberships/:id/cancel-after-refund   tiền ĐÃ chuyển ở payment-service (thuộc Financial Hardening, không đổi ở đây). gym-service không ngăn được và từ chối callback sẽ để lại một membership ACTIVE đã được hoàn giá; nó chỉ GHI NHẬN sự việc lên case đang mở (xem cancelAfterRefundViaTransaction của membership.service). Case khi đó không hoàn lần hai được: refundByAdmin cần membership ACTIVE.
 */
export async function assertRefundNotBypassingCase(membershipId: string, opts: { caseDecisionId?: string } = {}): Promise<void> {
  const cases = await prisma.gymComplaintCase.findMany({
    where: { membershipId },
    select: { id: true, status: true, execStatus: true, execDecisionId: true },
  });

  if (opts.caseDecisionId) {
    const ok = cases.some((c) => c.status === 'DECISION_APPROVED' && c.execStatus === 'EXECUTING' && c.execDecisionId === opts.caseDecisionId);
    if (!ok) {
      throw caseError(409, 'GYM_CASE_DECISION_MISMATCH', 'Quyết định của hồ sơ không khớp với gói hội viên cần hoàn tiền nên không thực hiện hoàn tiền');
    }
    return;
  }

  const open = cases.find((c) => c.status !== 'DECISION_APPROVED' && c.status !== 'REJECTED_INTAKE');
  if (open) {
    throw caseError(409, 'GYM_CASE_OPEN', 'Gói hội viên này đang có hồ sơ khiếu nại chưa kết thúc. Việc hoàn tiền phải đi qua hồ sơ đó', { caseId: open.id, status: open.status });
  }
  const decided = cases.find((c) => c.status === 'DECISION_APPROVED');
  if (decided) {
    throw caseError(409, 'GYM_CASE_DECISION_EXISTS', 'Gói hội viên này đã có quyết định được duyệt trong hồ sơ khiếu nại. Không hoàn tiền ngoài hồ sơ để tránh mâu thuẫn với quyết định đó', {
      caseId: decided.id,
      execStatus: decided.execStatus,
    });
  }
}

/**
 * B1 (chủ dự án DUYỆT CÓ ĐIỀU KIỆN) — sweep hết hạn membership phải GIỮ tiền chưa chốt của MỘT membership khi có case
 * về CHÍNH membership đó chưa xong. Các lý do giữ (đều chỉ về membership này; không bao giờ membership khác, không bao
 * giờ tiền khác của gym):
 *   OPEN_CASE                    case trên membership chưa ở DECISION_APPROVED / REJECTED_INTAKE (gồm APPEAL_REVIEW và mọi bước ở giữa)
 *   APPROVED_REFUND_UNEXECUTED   case ở DECISION_APPROVED, quyết định đã duyệt mới nhất có kết quả REFUND, và việc thực thi chưa BUSINESS_DONE
 *                                (NOT_STARTED, EXECUTING, EXEC_BLOCKED, NEEDS_HUMAN: bước tiền chưa xong không bao giờ bị giải phóng từ dưới tay một người)
 * Được giải phóng lại — qua đường giải phóng sẵn có, idempotent theo khóa MEMBERSHIP_RELEASE:<id> — khi case đã hoàn
 * tất: đóng không hoàn tiền (REJECTED_INTAKE, hoặc quyết định đã duyệt không có tiền), hoặc khoản hoàn đã thực thi
 * (BUSINESS_DONE).
 */
export type HoldReason = 'OPEN_CASE' | 'APPROVED_REFUND_UNEXECUTED';
export interface Hold {
  caseId: string;
  reason: HoldReason;
}
type HoldDb = Pick<typeof prisma, 'gymComplaintCase'>;

export async function membershipHolds(db: HoldDb, membershipIds: string[]): Promise<Map<string, Hold>> {
  const out = new Map<string, Hold>();
  if (membershipIds.length === 0) return out;
  const cases = await db.gymComplaintCase.findMany({
    where: { membershipId: { in: membershipIds }, status: { not: 'REJECTED_INTAKE' } },
    select: {
      id: true,
      membershipId: true,
      status: true,
      execStatus: true,
      proposals: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { outcome: true, approvals: { where: { result: 'APPROVED' }, select: { id: true } } } },
    },
  });
  for (const c of cases) {
    if (!c.membershipId || out.has(c.membershipId)) continue;
    if (c.status !== 'DECISION_APPROVED') {
      out.set(c.membershipId, { caseId: c.id, reason: 'OPEN_CASE' });
      continue;
    }
    const approved = c.proposals.find((p) => p.approvals.length > 0);
    const refund = approved && String(approved.outcome).startsWith('REFUND_');
    if (refund && c.execStatus !== 'BUSINESS_DONE') out.set(c.membershipId, { caseId: c.id, reason: 'APPROVED_REFUND_UNEXECUTED' });
  }
  return out;
}
