import { Prisma } from '../../generated/prisma';
import { prisma } from '../../repositories/prisma';
import { paymentClient } from '../../clients/payment.client';
import { caseError } from './errors';
import { replacementEnabled } from './flags';
import { assertAdmin, assertNotParty, lockCase, mutate, requireUuid, toJson, type Actor, type CaseRow, type Db } from './case.service';

/**
 * E3 (chủ dự án duyệt; cùng quy tắc A4 của user-service) — THAY THẾ một quyết định đã duyệt của Gym Case mà CHƯA có
 * tiền và CHƯA có tác động nghiệp vụ. Không gì khác thay được.
 *
 *   gì         đề xuất (admin A, có lý do) -> duyệt (admin B != A, không ai là bên liên quan của case) | từ chối (admin B). Khi đang PENDING, bên thực thi trả 409 REPLACEMENT_PENDING. Duyệt đưa case về FINDING_RECORDED (CAS trên version của case, dưới khóa dòng case, trục thực thi đặt lại NOT_STARTED) để đường thường — đề xuất mới, duyệt bốn mắt, thực thi — tạo quyết định MỚI. Việc giữ B1 giữ tiền của membership ở pending trong lúc đó (case đã mở lại).
 *   không bao giờ  các dòng duyệt / đề xuất / thực thi cũ không bị đụng (chỉ-thêm; quyết định cũ chỉ bị LOẠI khỏi "quyết định hiện hành" bởi bản thay thế đã duyệt), không tiền nào chuyển, không ghi membership / khiếu nại. Mọi thứ cho thấy có tác động — case EXECUTING / BUSINESS_DONE / NEEDS_HUMAN, một lần thực thi đã xong, một thao tác sổ cái dưới các khóa release / clawback của membership, chi trả đã giải phóng, clawback đã xong, membership đổi từ sau đề xuất, khiếu nại đã RESOLVED — đều bị từ chối 409 DECISION_HAS_EFFECT; sổ cái không đọc được thì bị từ chối 503 (fail closed khi có bất kỳ nghi ngờ). Từ chối thì không ghi gì.
 *   race       execute và replace được sắp thứ tự bằng khóa dòng case (+ CAS version): bản thay thế được đề xuất trước chặn việc bắt đầu thực thi; thực thi bắt đầu trước làm đề xuất thất bại (EXECUTING). Bên thua nhận 409.
 *   cờ         GYM_COMPLAINT_DECISION_REPLACEMENT_ENABLED chồng lên GYM_COMPLAINT_CASE_ENABLED, cả hai do cùng cổng runtime đánh giá (fail closed).
 */
type Tx = Prisma.TransactionClient;

function assertEnabled() {
  if (!replacementEnabled()) throw caseError(409, 'DECISION_REPLACEMENT_DISABLED', 'Chức năng thay thế quyết định đã duyệt đang tắt (chỉ bật được trong môi trường kiểm thử cô lập)');
}
const hasEffect = (reasons: string[]) => caseError(409, 'DECISION_HAS_EFFECT', 'Quyết định này đã có tác động (tiền hoặc nghiệp vụ) nên không thay thế được', { reasons });

/** Quyết định bên thực thi phải dùng: lần duyệt APPROVED mới nhất của case mà CHƯA bị bản thay thế đã duyệt thay thế. */
export async function currentApprovalWhere(db: Db, caseId: string) {
  const replaced = (await db.gymCaseDecisionReplacement.findMany({ where: { caseId, approvedAt: { not: null } }, select: { oldApprovalId: true } })).map((r) => r.oldApprovalId);
  return { result: 'APPROVED' as const, proposal: { caseId }, ...(replaced.length ? { id: { notIn: replaced } } : {}) };
}
export async function replacedApprovalIds(db: Db, caseId: string): Promise<string[]> {
  return (await db.gymCaseDecisionReplacement.findMany({ where: { caseId, approvedAt: { not: null } }, select: { oldApprovalId: true } })).map((r) => r.oldApprovalId);
}
/** True khi còn một bản thay thế chưa quyết (đọc dưới khóa dòng case để được sắp thứ tự so với lúc bên thực thi bắt đầu). */
export async function hasPendingReplacement(db: Db, caseId: string): Promise<boolean> {
  return (await db.gymCaseDecisionReplacement.count({ where: { caseId, approvedAt: null, rejectedAt: null } })) > 0;
}

interface Facts {
  caseStatus: string;
  execStatus: string;
  execDecisionId: string | null;
  approvalId: string;
  complaintStatus: string;
  membership: { id: string; status: string; payoutReleasedAt: string | null; refundClawbackDone: boolean; endDate: string | null } | null;
  ledgerKeysFound: string[];
  ledgerChecked: boolean;
}

/** Các khóa mà bước tiền của một quyết định hoàn tiền đã thực thi tồn tại trong payment-service. */
const ledgerKeysOf = (membershipId: string) => [`MEMBERSHIP_RELEASE:${membershipId}`, `REFERRAL_CLAWBACK:${membershipId}`];

/** Đọc payment-service TRƯỚC transaction (lời gọi mạng không được giữ khóa case). Không đọc được = 503. */
async function readLedger(membershipId: string | null): Promise<{ found: string[]; checked: boolean }> {
  if (!membershipId) return { found: [], checked: false };
  try {
    const r = await paymentClient.lookupLedgerOperations(ledgerKeysOf(membershipId));
    return { found: r.operations.map((o) => o.key), checked: true };
  } catch {
    throw caseError(503, 'LEDGER_UNREADABLE', 'Chưa đọc được sổ cái để kiểm tra quyết định có tác động tiền hay chưa. Vui lòng thử lại sau');
  }
}

/** Dữ kiện DB + phán quyết "không có tác động". Ném DECISION_HAS_EFFECT liệt kê mọi tác động tìm được. */
async function checkNoEffect(db: Db, c: CaseRow, approvalId: string, ledger: { found: string[]; checked: boolean }): Promise<Facts> {
  const reasons: string[] = [];
  if (c.status !== 'DECISION_APPROVED') throw caseError(409, 'CASE_STATE_NOT_ALLOWED', 'Hồ sơ chưa ở trạng thái đã duyệt quyết định', { status: c.status });
  if (c.execStatus !== 'NOT_STARTED' && c.execStatus !== 'EXEC_BLOCKED') reasons.push(`EXEC_STATUS_${c.execStatus}`);
  const done = await db.gymCaseExecution.count({ where: { caseId: c.id, decisionId: approvalId, state: { in: ['BUSINESS_DONE', 'NEEDS_HUMAN'] } } });
  if (done > 0) reasons.push('EXECUTION_RECORDED');
  const complaint = await db.gymComplaint.findUniqueOrThrow({ where: { id: c.complaintId }, select: { status: true } });
  if (complaint.status === 'RESOLVED') reasons.push('COMPLAINT_ALREADY_RESOLVED');
  let membership: Facts['membership'] = null;
  if (c.membershipId) {
    const m = await db.gymMembershipContract.findUnique({ where: { id: c.membershipId } });
    if (!m) reasons.push('MEMBERSHIP_MISSING');
    else {
      membership = { id: m.id, status: m.status, payoutReleasedAt: m.payoutReleasedAt?.toISOString() ?? null, refundClawbackDone: m.refundClawbackDone, endDate: m.endDate?.toISOString() ?? null };
      if (m.payoutReleasedAt) reasons.push('PAYOUT_ALREADY_RELEASED');
      if (m.refundClawbackDone) reasons.push('CLAWBACK_ALREADY_DONE');
      if (m.status === 'CANCELLED') reasons.push('MEMBERSHIP_CANCELLED');
      if (!ledger.checked) reasons.push('LEDGER_NOT_CHECKED');
      for (const k of ledger.found) reasons.push(`LEDGER_OPERATION_${k.split(':')[0]}`);
    }
  }
  if (reasons.length) throw hasEffect(reasons);
  return { caseStatus: c.status, execStatus: c.execStatus, execDecisionId: c.execDecisionId, approvalId, complaintStatus: complaint.status, membership, ledgerKeysFound: ledger.found, ledgerChecked: ledger.checked };
}

async function currentApproval(db: Db, caseId: string) {
  return db.gymCaseApproval.findFirst({ where: await currentApprovalWhere(db, caseId), orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
}

export const decisionReplacementService = {
  async propose(actor: Actor, caseId: string, reason: string, idempotencyKey?: string) {
    assertEnabled();
    assertAdmin(actor);
    requireUuid(caseId);
    const pre = await prisma.gymComplaintCase.findUnique({ where: { id: caseId } });
    if (!pre) throw caseError(404, 'CASE_NOT_FOUND', 'Không tìm thấy hồ sơ khiếu nại');
    const ledger = await readLedger(pre.membershipId);
    return mutate({
      actor,
      action: 'REPLACEMENT_PROPOSED',
      scope: caseId,
      idempotencyKey,
      body: { reason },
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        await assertNotParty(ctx.tx, c, actor.id);
        if (c.version !== pre.version) throw caseError(409, 'CASE_VERSION_CONFLICT', 'Hồ sơ vừa được cập nhật bởi người khác. Vui lòng tải lại rồi thử lại');
        if (await hasPendingReplacement(ctx.tx, c.id)) throw caseError(409, 'REPLACEMENT_PENDING', 'Hồ sơ đang có đề xuất thay thế chờ xử lý');
        const approval = await currentApproval(ctx.tx, c.id);
        if (!approval) throw caseError(409, 'DECISION_NOT_APPROVED', 'Hồ sơ chưa có quyết định được duyệt để thay thế');
        const facts = await checkNoEffect(ctx.tx, c, approval.id, ledger);
        let row;
        try {
          row = await ctx.tx.gymCaseDecisionReplacement.create({ data: { caseId: c.id, oldApprovalId: approval.id, proposedBy: actor.id, reason, checksAtProposal: toJson(facts) } });
        } catch (e) {
          if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw caseError(409, 'REPLACEMENT_PENDING', 'Hồ sơ đang có đề xuất thay thế chờ xử lý');
          throw e;
        }
        return { caseId: c.id, result: { id: row.id, status: 'PENDING', oldApprovalId: approval.id }, note: reason, detail: { checks: facts } };
      },
    });
  },

  async approve(actor: Actor, caseId: string, b: { reason: string; conflictOfInterestDeclaredNone: boolean }, idempotencyKey?: string) {
    assertEnabled();
    assertAdmin(actor);
    requireUuid(caseId);
    if (b.conflictOfInterestDeclaredNone !== true) throw caseError(403, 'CONFLICT_OF_INTEREST', 'Người duyệt phải khai báo không có xung đột lợi ích');
    const pre = await prisma.gymComplaintCase.findUnique({ where: { id: caseId } });
    if (!pre) throw caseError(404, 'CASE_NOT_FOUND', 'Không tìm thấy hồ sơ khiếu nại');
    const ledger = await readLedger(pre.membershipId);
    return mutate({
      actor,
      action: 'REPLACEMENT_APPROVED',
      scope: caseId,
      idempotencyKey,
      body: b,
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        await assertNotParty(ctx.tx, c, actor.id);
        if (c.version !== pre.version) throw caseError(409, 'CASE_VERSION_CONFLICT', 'Hồ sơ vừa được cập nhật bởi người khác. Vui lòng tải lại rồi thử lại');
        const rep = await ctx.tx.gymCaseDecisionReplacement.findFirst({ where: { caseId: c.id, approvedAt: null, rejectedAt: null } });
        if (!rep) throw caseError(409, 'NO_PENDING_REPLACEMENT', 'Không có đề xuất thay thế nào đang chờ');
        if (rep.proposedBy === actor.id) throw caseError(403, 'SELF_APPROVAL_FORBIDDEN', 'Người đề xuất thay thế không được tự duyệt đề xuất của mình');
        const approval = await currentApproval(ctx.tx, c.id);
        if (!approval || approval.id !== rep.oldApprovalId) throw caseError(409, 'DECISION_CHANGED', 'Quyết định hiện hành đã khác với quyết định được đề xuất thay thế');
        const facts = await checkNoEffect(ctx.tx, c, approval.id, ledger);
        // "membership không đổi": các dữ kiện quan trọng phải bằng thứ đã chứng minh lúc đề xuất
        const was = (rep.checksAtProposal as unknown as Facts).membership;
        if (was && facts.membership && (was.status !== facts.membership.status || was.payoutReleasedAt !== facts.membership.payoutReleasedAt || was.refundClawbackDone !== facts.membership.refundClawbackDone)) {
          throw hasEffect(['MEMBERSHIP_CHANGED_SINCE_PROPOSAL']);
        }
        await ctx.tx.gymCaseDecisionReplacement.update({ where: { id: rep.id }, data: { approvedBy: actor.id, approvedAt: new Date(), approvalReason: b.reason, checksAtApproval: toJson(facts) } });
        // về FINDING_RECORDED với trục thực thi mới — MỘT CAS trên version của case, được sắp thứ tự so với lúc bên
        // thực thi bắt đầu nhờ khóa dòng ở trên
        const moved = await ctx.tx.gymComplaintCase.updateMany({
          where: { id: c.id, version: c.version, status: 'DECISION_APPROVED', execStatus: { in: ['NOT_STARTED', 'EXEC_BLOCKED'] } },
          data: { status: 'FINDING_RECORDED', execStatus: 'NOT_STARTED', execDecisionId: null, version: { increment: 1 } },
        });
        if (moved.count !== 1) throw caseError(409, 'CASE_VERSION_CONFLICT', 'Hồ sơ vừa được cập nhật bởi người khác. Vui lòng tải lại rồi thử lại');
        ctx.transitions.push({ from: 'DECISION_APPROVED', to: 'FINDING_RECORDED', note: b.reason });
        return { caseId: c.id, result: { id: rep.id, status: 'APPROVED', caseStatus: 'FINDING_RECORDED', replacedApprovalId: approval.id }, note: b.reason, detail: { checks: facts } };
      },
    });
  },

  async reject(actor: Actor, caseId: string, reason: string, idempotencyKey?: string) {
    assertEnabled();
    assertAdmin(actor);
    requireUuid(caseId);
    return mutate({
      actor,
      action: 'REPLACEMENT_REJECTED',
      scope: caseId,
      idempotencyKey,
      body: { reason },
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        await assertNotParty(ctx.tx, c, actor.id);
        const rep = await ctx.tx.gymCaseDecisionReplacement.findFirst({ where: { caseId: c.id, approvedAt: null, rejectedAt: null } });
        if (!rep) throw caseError(409, 'NO_PENDING_REPLACEMENT', 'Không có đề xuất thay thế nào đang chờ');
        if (rep.proposedBy === actor.id) throw caseError(403, 'SELF_APPROVAL_FORBIDDEN', 'Người đề xuất thay thế không được tự quyết định đề xuất của mình');
        await ctx.tx.gymCaseDecisionReplacement.update({ where: { id: rep.id }, data: { rejectedBy: actor.id, rejectedAt: new Date(), rejectionReason: reason } });
        return { caseId: c.id, result: { id: rep.id, status: 'REJECTED' }, note: reason };
      },
    });
  },
};

export type { Tx };
