import { prisma } from '../../repositories/prisma';
import { paymentClient } from '../../clients/payment.client';
import { membershipService } from '../membership.service';
import { caseError, forbiddenRole } from './errors';
import { currentApprovalWhere, hasPendingReplacement, replacedApprovalIds } from './decision-replacement.service';
import { gymCaseEnabled } from './flags';
import { userClient } from '../../clients/user.client';
import {
  ackTimesOf,
  assertRefundable,
  fixedRefundOf,
  priorRefundFacts,
  supplementAvailable,
  gymLinkedUserIds,
  evidenceGuard,
  financialOf,
  notifyMember,
  requireUuid,
  toJson,
  type Actor,
  type CaseRow,
  type Tx,
} from './case.service';
import {
  appealOutcomeAllowed,
  changeAcknowledged,
  checkApprover,
  closureOf,
  deriveFinancialView,
  isRefundOutcome,
  isSupplementOutcome,
  formatVnd,
  memberResolutionText,
  outcomeFor,
  outcomeLabelVi,
  refundReasonFor,
  type CaseClass,
  type CaseStatus,
  type FindingKind,
  type Outcome,
  type PaymentObservation,
  type SnapshotEntry,
} from './rules';

/**
 * HỒ SƠ KHIẾU NẠI GYM — BÊN THỰC THI CaseDecision (design 1.2.2, 1.3.4, 1.7.4). Cửa DUY NHẤT để một Case đổi kết quả xử
 * lý khiếu nại hoặc chuyển tiền, và tiền chỉ ra qua membershipService.refundByAdmin có sẵn (nó tự tính số tiền: file
 * này không bao giờ truyền số tiền). Không có nguồn tiền mới, không tự hoàn tiền từ một khiếu nại: execute là lời gọi
 * admin tường minh trên một quyết định ĐÃ DUYỆT.
 *
 *   cờ          GYM_COMPLAINT_CASE_ENABLED, fail-closed (flags.ts): chỉ có hiệu lực khi NODE_ENV=test với DB test cô lập được chấp nhận.
 *   kiểm trước  mọi thứ được đọc lại từ database (id quyết định chỉ để CHỌN trong các lần duyệt của case): quyết định APPROVED + thuộc case NÀY; outcome TÍNH LẠI từ (loại, finding mới nhất); bốn mắt + xung đột lợi ích được kiểm lại; người thực thi không phải một bên liên quan; không có thay đổi bằng chứng chưa xác nhận; với hoàn tiền thì membership còn hoàn được. Từ chối trước khi bắt đầu thì không đổi gì.
 *   bắt đầu     MỘT transaction: compare-and-set trên case (NOT_STARTED | EXEC_BLOCKED -> EXECUTING) + dòng lịch sử STARTED (khóa GYM_CASE_DECISION:<id>).
 *   tiền        refundByAdmin(membership, actor đã xác minh, lý do). Tự nó retry an toàn (khóa idempotency của payment + refundClawbackDone).
 *   kết thúc    MỘT transaction: EXECUTING -> BUSINESS_DONE + dòng BUSINESS_DONE (thứ payment-service trả về) + khiếu nại RESOLVED. BUSINESS_DONE nghĩa là lối ra nghiệp vụ đã trả lời; KHÔNG phải "tiền đã tới": trục tiền được SUY RA từ các câu trả lời payment đã lưu (rules.deriveFinancialView).
 *   crash       reconcileExecution đọc trạng thái thật trước: membership còn ACTIVE -> chạy lại refundByAdmin (an toàn); membership CANCELLED -> phát lại lần giải phóng của payment-service theo khóa của nó và chỉ chấp nhận khi nó cho thấy có hoàn tiền cho hội viên; mọi trường hợp khác -> NEEDS_HUMAN. Không bao giờ retry mù.
 *
 * Danh tính: refundByAdmin nhận actor ĐÃ XÁC MINH (admin trong token). Các lời gọi của nó sang payment-service là route
 * nội bộ dùng secret và không mang admin id, nên vấn đề B-6 đã biết (adminId lấy từ body của POST
 * /admin/payments/:id/refund) KHÔNG nằm trên đường này; lớp này không bao giờ gọi route đó.
 */
export const EXECUTION_IN_PROGRESS = 'EXECUTION_IN_PROGRESS';
export const executionKey = (decisionId: string) => `GYM_CASE_DECISION:${decisionId}`;

export interface RefundResult {
  refundAmount: number;
  clawback: { recovered: string; shortfall: string } | null;
  release: { refundedToClient?: string; shortfall?: string } & Record<string, unknown>;
}
export interface ExecDeps {
  /** Cửa ra tiền. Mặc định: membershipService.refundByAdmin. */
  refund: (membershipId: string, actorId: string, reason: 'TRANSACTION_ERROR' | 'GYM_CLOSED' | 'GYM_VIOLATION_SUSPENDED', caseDecisionId: string, fixedAmount: number) => Promise<RefundResult>;
  /** Q5: hoàn bù của kháng nghị sau-hoàn-tiền (CHỈ phần chênh lệch). Mặc định: paymentClient.refundMembershipSupplement, idempotent theo khóa. */
  supplement?: (m: { id: string; paymentTxnId: string; gymId: string; clientId: string }, amount: number, decisionId: string) => Promise<{ refundedToClient?: string; shortfall?: string; gymShortfall?: string; obligationId?: string }>;
  /** Phát lại lần giải phóng của payment-service cho một membership theo khóa của nó (đọc idempotent câu trả lời đầu tiên). Mặc định: paymentClient.releaseMembershipPending với refund 0. */
  replayRelease: (m: { id: string; paymentTxnId: string; gymId: string; clientId: string; ptUserId: string | null }) => Promise<{ refundedToClient?: string; shortfall?: string }>;
  /** ĐIỂM CẮM CHO TEST — được await sau khi case đặt EXECUTING và trước khi tiền được yêu cầu chuyển. */
  afterExecutingCas?: () => Promise<void>;
  /** ĐIỂM CẮM CHO TEST — được await sau khi refundByAdmin trả về và trước khi ghi BUSINESS_DONE. */
  afterRefund?: () => Promise<void>;
}
export const defaultExecDeps = (): ExecDeps => ({
  refund: (membershipId, actorId, reason, caseDecisionId, fixedAmount) => membershipService.refundByAdmin(membershipId, actorId, reason, { caseDecisionId, fixedAmount }) as unknown as Promise<RefundResult>,
  supplement: (m, amount, decisionId) =>
    paymentClient.refundMembershipSupplement({
      transactionId: m.paymentTxnId,
      gymId: m.gymId,
      clientId: m.clientId,
      amount: amount.toFixed(2),
      label: `Membership ${m.id} appeal supplement`,
      idempotencyKey: `GYM_CASE_APPEAL_SUPPLEMENT:${decisionId}`,
    }),
  replayRelease: (m) =>
    paymentClient.releaseMembershipPending({
      transactionId: m.paymentTxnId,
      gymId: m.gymId,
      clientId: m.clientId,
      ptUserId: m.ptUserId,
      refundToClient: '0',
      membershipStatus: 'CANCELLED',
      label: `Membership ${m.id} case replay`,
      idempotencyKey: `MEMBERSHIP_RELEASE:${m.id}`,
    }),
});

function blockedError(reason: string, message: string) {
  return caseError(409, 'EXEC_BLOCKED', message, { reason });
}

interface Loaded {
  c: CaseRow & { complaint: { id: string; status: string; reporterUserId: string | null } };
  approval: NonNullable<Awaited<ReturnType<typeof findApproval>>>;
  outcome: Outcome;
}
const approvalInclude = { proposal: { include: { finding: true } } } as const;
async function findApproval(where: { id: string } | { result: 'APPROVED'; proposal: { caseId: string } }) {
  return 'id' in where ? prisma.gymCaseApproval.findUnique({ where, include: approvalInclude }) : prisma.gymCaseApproval.findFirst({ where, include: approvalInclude, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
}

/** Mọi thứ được đọc lại từ database. */
async function loadAndCheck(actor: Actor, caseId: string, decisionId: string | undefined): Promise<Loaded> {
  if (actor.role !== 'ADMIN') throw forbiddenRole();
  if (!gymCaseEnabled()) throw caseError(409, 'GYM_CASE_DISABLED', 'Lớp hồ sơ khiếu nại phòng gym đang tắt (chỉ bật được trong môi trường kiểm thử cô lập)');
  requireUuid(caseId);
  if (decisionId !== undefined) requireUuidDecision(decisionId);
  const c = await prisma.gymComplaintCase.findUnique({ where: { id: caseId }, include: { complaint: { select: { id: true, status: true, reporterUserId: true } } } });
  if (!c) throw caseError(404, 'CASE_NOT_FOUND', 'Không tìm thấy hồ sơ khiếu nại');
  let approval;
  if (decisionId) {
    approval = await findApproval({ id: decisionId });
    if (!approval) throw caseError(404, 'DECISION_NOT_FOUND', 'Không tìm thấy quyết định');
    if (approval.proposal.caseId !== c.id) throw caseError(409, 'DECISION_WRONG_CASE', 'Quyết định này không thuộc hồ sơ');
  } else {
    // E3: quyết định hiện hành = lần duyệt APPROVED mới nhất KHÔNG bị một bản thay thế đã duyệt thay thế
    approval = await prisma.gymCaseApproval.findFirst({ where: await currentApprovalWhere(prisma, c.id), include: approvalInclude, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    if (!approval) throw caseError(409, 'DECISION_NOT_APPROVED', 'Hồ sơ chưa có quyết định được duyệt');
  }
  if (approval.result !== 'APPROVED') throw caseError(409, 'DECISION_NOT_APPROVED', 'Quyết định chưa được duyệt');
  if ((await replacedApprovalIds(prisma, c.id)).includes(approval.id)) throw caseError(409, 'DECISION_REPLACED', 'Quyết định này đã được thay thế: chưa thực thi được', { decisionId: approval.id });
  if (await hasPendingReplacement(prisma, c.id)) throw caseError(409, 'REPLACEMENT_PENDING', 'Quyết định này đang có đề xuất thay thế chờ xử lý: chưa thực thi được');
  if (c.status !== 'DECISION_APPROVED') throw caseError(409, 'CASE_STATE_NOT_ALLOWED', 'Hồ sơ chưa ở trạng thái đã duyệt quyết định', { status: c.status });

  // Outcome được tính lại từ (loại case, finding mà đề xuất dựa vào) — và finding đó vẫn phải là finding mới nhất của
  // case.
  const latest = await prisma.gymCaseFinding.findFirst({ where: { caseId: c.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } });
  const recomputed = outcomeFor(c.caseClass as CaseClass, approval.proposal.finding.finding as FindingKind);
  // Q5: kháng nghị được xét SAU khi một khoản hoàn đã xong dưới quyết định TRƯỚC dùng các outcome sau-hoàn-tiền (bước
  // đề xuất đã kiểm chúng với finding).
  const afterRefund = await priorRefundFacts(prisma, c.id, approval.id);
  const outcomeOk = afterRefund ? appealOutcomeAllowed(approval.proposal.finding.finding as FindingKind, approval.proposal.outcome as Outcome) : recomputed === approval.proposal.outcome;
  if (!outcomeOk || latest?.id !== approval.proposal.findingId) {
    throw caseError(409, 'OUTCOME_MISMATCH', 'Kết quả của quyết định không khớp với kết luận của hồ sơ', { stored: approval.proposal.outcome, recomputed });
  }

  const gym = await prisma.gym.findUnique({ where: { id: c.gymId }, select: { ownerId: true } });
  const linkedUserIds = await gymLinkedUserIds(prisma, c.gymId);
  const verdict = checkApprover({
    approverId: approval.approverId,
    approverRole: 'ADMIN',
    proposerId: approval.proposal.proposerId,
    investigatorId: c.investigatorId,
    reporterUserId: c.reporterUserId,
    gymOwnerId: gym?.ownerId ?? null,
    linkedUserIds,
    conflictOfInterestDeclaredNone: approval.conflictOfInterestDeclaredNone,
  });
  if (!verdict.ok) throw caseError(verdict.status, verdict.code, verdict.message);
  if (actor.id === c.reporterUserId || (gym?.ownerId && actor.id === gym.ownerId) || linkedUserIds.includes(actor.id)) {
    throw caseError(403, 'CONFLICT_OF_INTEREST', 'Quản trị viên là một bên của vụ việc nên không được thực thi');
  }
  return { c, approval, outcome: approval.proposal.outcome as Outcome };
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function requireUuidDecision(id: string) {
  if (!UUID_RE.test(id)) throw caseError(404, 'DECISION_NOT_FOUND', 'Không tìm thấy quyết định');
}

async function assertEvidenceUnchanged(l: Loaded): Promise<void> {
  const { c, approval } = l;
  if (!(c.execStatus === 'NOT_STARTED' || c.execStatus === 'EXEC_BLOCKED')) return; // a replay must still answer
  const raw = await evidenceGuard(prisma, c, approval.proposal.evidenceSnapshot as unknown as SnapshotEntry[]);
  // E1: với khoản hoàn có báo giá cố định, status / ngày / check-in của membership có thể hợp lệ thay đổi (kỳ kết thúc
  // khi case đang chạy); bên thực thi tự kiểm các sự kiện quan trọng (status ACTIVE|EXPIRED, tiền còn được giữ), nên
  // riêng sự lệch đó không được làm kẹt một quyết định đã duyệt.
  const staleLive = isRefundOutcome(l.outcome) ? raw.staleLive.filter((s) => !s.startsWith('MEMBERSHIP_RECORD#') && !s.startsWith('CHECKIN_SUMMARY#')) : raw.staleLive;
  const guard = { ...raw, staleLive, changed: raw.newIds.length > 0 || raw.mutatedIds.length > 0 || staleLive.length > 0 };
  if (!guard.changed) return;
  const acked = changeAcknowledged(guard, approval.evidenceChangeAcknowledged, await ackTimesOf(prisma, c));
  const afterApproval = guard.staleLive.length > 0 || (guard.lastChangeAt !== null && guard.lastChangeAt.getTime() > approval.createdAt.getTime());
  if (!acked || afterApproval) {
    throw caseError(409, 'EVIDENCE_CHANGED', 'Bằng chứng đã thay đổi sau khi quyết định được duyệt mà chưa được xác nhận', { changedIds: guard.newIds, staleLive: guard.staleLive });
  }
}

async function recordBlocked(c: { id: string; membershipId: string | null }, approval: { id: string; proposal: { outcome: any } }, actor: Actor, reason: string, message: string): Promise<never> {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM gym_complaint_cases WHERE id = ${c.id}::uuid FOR UPDATE`;
    const cur = await tx.gymComplaintCase.findUniqueOrThrow({ where: { id: c.id } });
    if (cur.execStatus === 'BUSINESS_DONE' || cur.execStatus === 'NEEDS_HUMAN') return;
    await tx.gymComplaintCase.update({ where: { id: c.id }, data: { execStatus: 'EXEC_BLOCKED', execDecisionId: approval.id, version: { increment: 1 } } });
    await tx.gymCaseExecution.create({
      data: { caseId: c.id, decisionId: approval.id, outcome: approval.proposal.outcome, actorUserId: actor.id, idempotencyKey: executionKey(approval.id), attempt: 0, state: 'BLOCKED', blockedReason: reason, note: message },
    });
    await tx.gymCaseEvent.create({ data: { caseId: c.id, actorUserId: actor.id, actorRole: actor.role, action: 'EXECUTION_BLOCKED', note: reason, payload: toJson({ reason, decisionId: approval.id }) } });
  });
  throw blockedError(reason, message);
}

async function recordNeedsHuman(c: { id: string }, approval: { id: string; proposal: { outcome: any } }, actor: Actor, reason: string, detail?: unknown): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM gym_complaint_cases WHERE id = ${c.id}::uuid FOR UPDATE`;
    const cur = await tx.gymComplaintCase.findUniqueOrThrow({ where: { id: c.id } });
    if (cur.execStatus === 'BUSINESS_DONE') return;
    await tx.gymComplaintCase.update({ where: { id: c.id }, data: { execStatus: 'NEEDS_HUMAN', execDecisionId: approval.id, version: { increment: 1 } } });
    await tx.gymCaseExecution.create({
      data: { caseId: c.id, decisionId: approval.id, outcome: approval.proposal.outcome, actorUserId: actor.id, idempotencyKey: executionKey(approval.id), attempt: 0, state: 'NEEDS_HUMAN', blockedReason: reason, response: detail === undefined ? undefined : toJson(detail) },
    });
    await tx.gymCaseEvent.create({ data: { caseId: c.id, actorUserId: actor.id, actorRole: actor.role, action: 'EXECUTION_NEEDS_HUMAN', note: reason, payload: toJson({ reason, decisionId: approval.id, detail: detail ?? null }) } });
  });
}

/** Thứ bên thực thi nhớ từ các câu trả lời của payment-service; trục tiền được suy ra từ đây. */
function observationFrom(r: RefundResult, clawbackWasAlreadyDone: boolean, hasReferral: boolean): PaymentObservation {
  return {
    refundAmount: String(r.refundAmount),
    refundedToClient: r.release?.refundedToClient ?? null,
    releaseShortfall: r.release?.shortfall ?? null,
    // clawback null là bình thường khi không có giới thiệu hoặc không có gì để thu hồi; chỉ là "chưa quan sát được" khi
    // một lần thử trước đã chạy bước clawback
    clawbackObserved: !(hasReferral && clawbackWasAlreadyDone && r.clawback === null),
    clawbackRecovered: r.clawback?.recovered ?? null,
    clawbackShortfall: r.clawback?.shortfall ?? null,
    observedAt: new Date().toISOString(),
  };
}

async function finish(c: { id: string; complaintId: string; reporterUserId: string }, approval: { id: string; approverId: string; proposal: { outcome: any } }, actor: Actor, via: string, observation: PaymentObservation | null) {
  const outcome = approval.proposal.outcome as Outcome;
  const view = deriveFinancialView({ outcome, execStatus: 'BUSINESS_DONE', observation });
  // Q5: kết quả RESOLVE_* đạt được qua một kháng nghị SAU khoản hoàn (hội viên giữ số đã được trả; câu chữ và bản ghi
  // nói rõ điều đó)
  const afterRefund = isRefundOutcome(outcome) ? null : await priorRefundFacts(prisma, c.id, approval.id);
  const text = memberResolutionText(outcome, view, { afterRefundAppeal: !!afterRefund });
  const gymFavour = !!afterRefund && outcome === 'RESOLVE_INSUFFICIENT_EVIDENCE';
  const manualHandling = gymFavour
    ? { kind: 'APPEAL_OVERTURNED_FOR_GYM', status: 'OPEN_MANUAL_HANDLING', autoDebitMember: false, refundedToMember: afterRefund!.refundedSoFar.toFixed(2), decidedBy: approval.approverId, note: 'Kháng nghị cho rằng khoản hoàn trước đó không có căn cứ. KHÔNG tự trừ ví của hội viên; cần người có thẩm quyền xử lý thủ công.' }
    : null;
  const response = { outcome, decisionId: approval.id, via, payment: observation, resolutionText: text, ...(afterRefund ? { afterRefundAppeal: true, refundedBefore: afterRefund.refundedSoFar.toFixed(2) } : {}), ...(manualHandling ? { manualHandling } : {}) };
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM gym_complaint_cases WHERE id = ${c.id}::uuid FOR UPDATE`;
    const r = await tx.gymComplaintCase.updateMany({ where: { id: c.id, execStatus: 'EXECUTING', execDecisionId: approval.id }, data: { execStatus: 'BUSINESS_DONE', version: { increment: 1 } } });
    if (r.count !== 1) throw caseError(409, 'EXECUTION_STATE_CHANGED', 'Trạng thái thực thi của hồ sơ đã thay đổi');
    await tx.gymCaseExecution.create({
      data: { caseId: c.id, decisionId: approval.id, outcome, actorUserId: actor.id, idempotencyKey: executionKey(approval.id), attempt: 0, state: 'BUSINESS_DONE', response: toJson(response) },
    });
    // Khiếu nại được giải quyết Ở ĐÂY (và chỉ ở đây với khiếu nại có case): cùng câu chữ nói với hội viên.
    await tx.gymComplaint.update({ where: { id: c.complaintId }, data: { status: 'RESOLVED', adminResponse: text, resolvedAt: new Date(), resolvedBy: actor.id } });
    await tx.gymCaseEvent.create({ data: { caseId: c.id, actorUserId: actor.id, actorRole: actor.role, action: 'EXECUTION_BUSINESS_DONE', note: via, payload: toJson(response) } });
    // Q5: BẢN GHI xử lý thủ công của kháng nghị bị lật có lợi cho gym (lịch sử chỉ-thêm, cùng transaction với việc
    // đóng). Không đụng ví nào.
    if (manualHandling) {
      const row = await tx.gymComplaintCase.findUniqueOrThrow({ where: { id: c.id }, select: { membershipId: true, gymId: true, reporterUserId: true } });
      await tx.gymCaseEvent.create({ data: { caseId: c.id, actorUserId: actor.id, actorRole: actor.role, action: 'APPEAL_GYM_FAVOUR_MANUAL_HANDLING', note: manualHandling.note, payload: toJson({ ...manualHandling, decisionId: approval.id, membershipId: row.membershipId, gymId: row.gymId, memberUserId: row.reporterUserId }) } });
    }
  });
  if (manualHandling) {
    await userClient.notifyAdmins({ id: `gym-case-appeal-gym-favour:${c.id}`, text: `Một kháng nghị hồ sơ khiếu nại phòng gym được kết luận có lợi cho phòng tập sau khi đã hoàn ${formatVnd(manualHandling.refundedToMember)} cho hội viên. Cần xử lý thủ công, hệ thống không tự trừ ví hội viên.`, eventType: 'GYM_COMPLAINT_CASE_APPEAL_MANUAL_HANDLING', entityType: 'GYM_COMPLAINT_CASE', entityId: c.id });
  }
  await notifyMember({ id: c.id, reporterUserId: c.reporterUserId }, text, 'GYM_COMPLAINT_CASE_RESOLVED', 'CONCLUSION'); // A1: a DELIVERED CONCLUSION notice starts the 14-day appeal window
  return { view, text };
}

function answer(l: { c: CaseRow; outcome: Outcome }, replayed: boolean, view: ReturnType<typeof deriveFinancialView>) {
  return {
    replayed,
    executionState: 'BUSINESS_DONE' as const,
    outcome: l.outcome,
    outcomeLabel: outcomeLabelVi(l.outcome),
    money: view,
    closure: closureOf('DECISION_APPROVED', 'BUSINESS_DONE', view),
  };
}

/** Chạy bước tiền (nếu outcome có) cho case đang EXECUTING, rồi ghi phần kết thúc. Dùng cho lần chạy đầu và cho việc phục hồi. */
async function runAndFinish(l: Loaded, actor: Actor, deps: ExecDeps, via: string) {
  const { c, approval, outcome } = l;
  let observation: PaymentObservation | null = null;
  if (isSupplementOutcome(outcome)) {
    // Q5: CHỈ phần chênh lệch, đọc lại NGAY BÂY GIỜ từ những gì case đã chi (idempotent theo id quyết định; không bao
    // giờ hoàn đầy đủ lần hai).
    const prior = await priorRefundFacts(prisma, c.id, approval.id);
    if (!prior) throw caseError(409, 'NO_PRIOR_REFUND', 'Hồ sơ này chưa có khoản hoàn nào đã thực hiện nên không có phần chênh lệch để hoàn thêm');
    if (prior.shortfall > 0) await recordBlocked(c, approval, actor, 'PRIOR_REFUND_SHORTFALL', 'Lần hoàn trước còn khoản chưa trả được (cần đối soát) nên chưa hoàn thêm được. Chưa có khoản tiền nào được chuyển');
    const amount = await supplementAvailable(prisma, c, prior.refundedSoFar);
    const m = await prisma.gymMembershipContract.findUnique({ where: { id: c.membershipId! } });
    if (!m || !m.paymentTxnId) throw caseError(409, 'MEMBERSHIP_NOT_REFUNDABLE', 'Gói hội viên không còn giao dịch thanh toán để hoàn thêm');
    let refundedNow = '0.00';
    let shortfall = '0.00';
    let gymShortfall: string | null = null;
    let gymDebtObligationId: string | null = null;
    if (amount > 0) {
      try {
        const r = await (deps.supplement ?? defaultExecDeps().supplement!)({ id: m.id, paymentTxnId: m.paymentTxnId, gymId: m.gymId, clientId: m.clientId }, amount, approval.id);
        refundedNow = String(r?.refundedToClient ?? amount.toFixed(2));
        shortfall = String(r?.shortfall ?? '0.00'); // what the MEMBER is short: payment-service pays the member in full, so this is 0.00
        gymShortfall = r?.gymShortfall && Number(r.gymShortfall) > 0 ? String(r.gymShortfall) : null; // Q1: the gym's unfunded share (platform fronted it, GYM_DEBT obligation)
        gymDebtObligationId = r?.obligationId ? String(r.obligationId) : null;
      } catch (e: any) {
        if (typeof e?.status === 'number' && e.status >= 400 && e.status < 500) {
          await recordBlocked(c, approval, actor, `SUPPLEMENT_REFUSED:${String(e?.message ?? e?.status)}`.slice(0, 200), 'Hệ thống chưa hoàn thêm được phần chênh lệch (cổng thanh toán từ chối hoặc chưa hỗ trợ). Chưa có khoản tiền nào được chuyển');
        }
        throw e; // 5xx / network: stays EXECUTING; reconcile re-runs it (same payment idempotency key)
      }
    }
    observation = { refundAmount: String(amount), refundedToClient: refundedNow, releaseShortfall: shortfall, clawbackObserved: true, ...(gymShortfall ? { gymShortfall, gymDebtObligationId } : {}), observedAt: new Date().toISOString() };
    if (deps.afterRefund) await deps.afterRefund();
    return finish(c, approval, actor, via, observation);
  }
  if (isRefundOutcome(outcome)) {
    const reason = refundReasonFor(outcome)!;
    const pre = await prisma.gymMembershipContract.findUnique({ where: { id: c.membershipId! }, include: { referral: true } });
    const quote = await fixedRefundOf(prisma, c.id);
    if (!quote) throw caseError(409, 'REFUND_QUOTE_MISSING', 'Hồ sơ chưa chốt số tiền hoàn tại ngày khiếu nại');
    const fixed = Math.min(Number(quote.amount), Number(quote.pricePaid)); // never above what was paid
    if (pre?.payoutReleasedAt && pre.status !== 'CANCELLED' && fixed > 0) {
      // E1: tiền đang giữ cho membership NÀY đã được giải phóng (trước khi case tồn tại / ngoài case). Không trả gì,
      // không lấy từ membership khác hay tiền của gym: phần thiếu được ghi lại và case đóng ở NEEDS_RECONCILIATION —
      // không bao giờ hiện là đã trả.
      observation = { refundAmount: String(fixed), refundedToClient: '0.00', releaseShortfall: fixed.toFixed(2), clawbackObserved: true, observedAt: new Date().toISOString() };
      return finish(c, approval, actor, via + ':HELD_MONEY_GONE', observation);
    }
    let r: RefundResult;
    try {
      r = await deps.refund(c.membershipId!, actor.id, reason, approval.id, fixed);
    } catch (e: any) {
      // refundByAdmin từ chối (409/404/400) TRƯỚC mọi bước tiền khi membership không còn hoàn được: chưa có gì chuyển,
      // case chờ.
      if (typeof e?.status === 'number' && e.status >= 400 && e.status < 500) {
        await recordBlocked(c, approval, actor, `REFUND_REFUSED:${String(e?.message ?? e?.status)}`.slice(0, 200), 'Hệ thống từ chối hoàn tiền cho gói hội viên này (không còn ở trạng thái hoàn được). Chưa có khoản tiền nào được chuyển');
      }
      throw e; // 5xx / network: the case stays EXECUTING; reconcileExecution reads the real state before anything is retried
    }
    observation = observationFrom(r, !!pre?.refundClawbackDone, !!pre?.referral);
    if (deps.afterRefund) await deps.afterRefund();
  }
  return finish(c, approval, actor, via, observation);
}

export const complaintCaseExecutionService = {
  /**
   * Thực thi quyết định đã duyệt của một case. Trả { executionState: "BUSINESS_DONE", money (suy ra), ... } hoặc ném
   * lời từ chối có mã: 404/409/403 với `code` ổn định; EXEC_BLOCKED / NEEDS_HUMAN / EXECUTION_IN_PROGRESS là 409 kèm
   * `details.reason`.
   */
  async executeDecision(actor: Actor, caseId: string, opts: { decisionId?: string } = {}, deps: ExecDeps = defaultExecDeps()) {
    const l = await loadAndCheck(actor, caseId, opts.decisionId);
    const { c, approval, outcome } = l;
    const key = executionKey(approval.id);

    // Đã thực thi: trả CÙNG câu trả lời, không gì chạy lại (không hoàn lần hai).
    if (c.execStatus === 'BUSINESS_DONE' && c.execDecisionId === approval.id) {
      const executions = await prisma.gymCaseExecution.findMany({ where: { caseId: c.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      return answer(l, true, financialOf(c, outcome, executions));
    }
    if (c.execStatus === 'EXECUTING') throw caseError(409, EXECUTION_IN_PROGRESS, 'Quyết định đang được thực thi (hoặc lần thực thi trước chưa kết thúc). Dùng đối chiếu thực thi để xử lý', { decisionId: approval.id });
    if (c.execStatus === 'NEEDS_HUMAN') throw caseError(409, 'NEEDS_HUMAN', 'Việc thực thi quyết định này đang chờ người xem xét');
    if (c.execDecisionId && c.execDecisionId !== approval.id) throw caseError(409, 'DECISION_MISMATCH', 'Hồ sơ đã gắn với một quyết định khác');

    await assertEvidenceUnchanged(l);
    if (isRefundOutcome(outcome)) {
      try {
        await assertRefundable(prisma, c);
      } catch (e: any) {
        if (e?.status === 409 || e?.status === 404) await recordBlocked(c, approval, actor, String(e?.code ?? 'MEMBERSHIP_NOT_REFUNDABLE'), String(e?.message ?? 'Gói hội viên không hoàn được'));
        throw e;
      }
    }

    // BẮT ĐẦU: CAS trên case + dòng STARTED, một transaction.
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM gym_complaint_cases WHERE id = ${c.id}::uuid FOR UPDATE`;
      const r = await tx.gymComplaintCase.updateMany({
        where: { id: c.id, execStatus: { in: ['NOT_STARTED', 'EXEC_BLOCKED'] }, OR: [{ execDecisionId: null }, { execDecisionId: approval.id }] },
        data: { execStatus: 'EXECUTING', execDecisionId: approval.id, version: { increment: 1 } },
      });
      if (r.count !== 1) throw caseError(409, EXECUTION_IN_PROGRESS, 'Quyết định đang được thực thi bởi một lệnh khác', { decisionId: approval.id });
      // E3: được sắp thứ tự với một lần thay thế bằng khóa dòng case đã lấy ở trên — bản được đề xuất hay duyệt trước
      // thời điểm này sẽ chặn việc bắt đầu
      if (await hasPendingReplacement(tx, c.id)) throw caseError(409, 'REPLACEMENT_PENDING', 'Quyết định này đang có đề xuất thay thế chờ xử lý: chưa thực thi được');
      if ((await replacedApprovalIds(tx, c.id)).includes(approval.id)) throw caseError(409, 'DECISION_REPLACED', 'Quyết định này đã được thay thế: chưa thực thi được');
      const attempt = (await tx.gymCaseExecution.count({ where: { idempotencyKey: key, state: 'STARTED' } })) + 1;
      await tx.gymCaseExecution.create({ data: { caseId: c.id, decisionId: approval.id, outcome, actorUserId: actor.id, idempotencyKey: key, attempt, state: 'STARTED' } });
      await tx.gymCaseEvent.create({ data: { caseId: c.id, actorUserId: actor.id, actorRole: actor.role, action: 'EXECUTION_STARTED', note: `attempt ${attempt}`, payload: toJson({ decisionId: approval.id, outcome, attempt }) } });
    });
    if (deps.afterExecutingCas) await deps.afterExecutingCas();

    const { view } = await runAndFinish(l, actor, deps, 'EXECUTE');
    return answer(l, false, view);
  },

  /**
   * Phục hồi sau crash cho case bị bỏ ở EXECUTING. Đọc trạng thái thật trước:
   *   không có bước tiền (RESOLVE_*)                      -> BUSINESS_DONE
   *   membership còn ACTIVE                               -> refundByAdmin lần nữa (khóa idempotency làm lần chạy thứ hai an toàn)
   *   membership CANCELLED và phát lại lần giải phóng cho thấy có hoàn cho hội viên -> BUSINESS_DONE (kết quả clawback lúc đó CHƯA quan sát -> cờ reconcile)
   *   mọi trường hợp khác (bị hủy nơi khác / hết hạn / không đọc được) -> NEEDS_HUMAN, không retry
   */
  async reconcileExecution(actor: Actor, caseId: string, deps: ExecDeps = defaultExecDeps()) {
    if (actor.role !== 'ADMIN') throw forbiddenRole();
    if (!gymCaseEnabled()) throw caseError(409, 'GYM_CASE_DISABLED', 'Lớp hồ sơ khiếu nại phòng gym đang tắt (chỉ bật được trong môi trường kiểm thử cô lập)');
    requireUuid(caseId);
    const c = await prisma.gymComplaintCase.findUnique({ where: { id: caseId }, include: { complaint: { select: { id: true, status: true, reporterUserId: true } } } });
    if (!c) throw caseError(404, 'CASE_NOT_FOUND', 'Không tìm thấy hồ sơ khiếu nại');
    if (c.execStatus !== 'EXECUTING' || !c.execDecisionId) return { action: 'NOTHING_TO_RECONCILE' as const, execStatus: c.execStatus };
    const approval = await findApproval({ id: c.execDecisionId });
    if (!approval || approval.proposal.caseId !== c.id) return { action: 'NEEDS_HUMAN' as const, reason: 'DECISION_UNREADABLE' };
    const outcome = approval.proposal.outcome as Outcome;
    const l: Loaded = { c, approval, outcome };
    const handOver = async (reason: string, detail?: unknown) => {
      await recordNeedsHuman(c, approval, actor, reason, detail);
      return { action: 'NEEDS_HUMAN' as const, reason };
    };
    if (isSupplementOutcome(outcome)) {
      const r = await runAndFinish(l, actor, deps, 'RECONCILE_RERUN_SUPPLEMENT'); // the payment idempotency key makes a second run a replay, never a second payment
      return { action: 'RERAN_SUPPLEMENT' as const, ...answer(l, false, r.view) };
    }
    if (!isRefundOutcome(outcome)) {
      const { view } = await finish(c, approval, actor, 'RECONCILE_NO_MONEY_STEP', null);
      return { action: 'BUSINESS_DONE' as const, ...answer(l, false, view) };
    }
    let m;
    try {
      m = await prisma.gymMembershipContract.findUnique({ where: { id: c.membershipId! }, include: { referral: true } });
    } catch (e: any) {
      return handOver('STATE_UNREADABLE', { message: String(e?.message ?? '').slice(0, 200) });
    }
    if (!m) return handOver('MEMBERSHIP_MISSING');
    if (m.status === 'ACTIVE' || (m.status === 'EXPIRED' && !m.payoutReleasedAt)) {
      const r = await runAndFinish(l, actor, deps, 'RECONCILE_RERUN');
      return { action: 'RERAN_REFUND' as const, ...answer(l, false, r.view) };
    }
    if (m.status === 'CANCELLED' && m.paymentTxnId) {
      let rel: { refundedToClient?: string; shortfall?: string };
      try {
        rel = await deps.replayRelease({ id: m.id, paymentTxnId: m.paymentTxnId, gymId: m.gymId, clientId: m.clientId, ptUserId: m.referral?.referrerPtUserId ?? null });
      } catch (e: any) {
        return handOver('RELEASE_REPLAY_UNREADABLE', { message: String(e?.message ?? '').slice(0, 200) });
      }
      if (Number(rel?.refundedToClient ?? 0) > 0) {
        const obs: PaymentObservation = { refundedToClient: rel.refundedToClient ?? null, releaseShortfall: rel.shortfall ?? null, clawbackObserved: !m.referral, observedAt: new Date().toISOString() };
        const { view } = await finish(c, approval, actor, 'RECONCILE_ALREADY_REFUNDED', obs);
        return { action: 'BUSINESS_DONE' as const, ...answer(l, false, view) };
      }
      return handOver('CANCELLED_WITHOUT_REFUND_BY_THIS_DECISION', { refundedToClient: rel?.refundedToClient ?? null });
    }
    return handOver('MEMBERSHIP_STATE_UNEXPECTED', { status: m.status });
  },

  /** Sweep phục hồi: mọi case đã EXECUTING quá `olderThanMs`. */
  async reconcileStale(actor: Actor, olderThanMs = 60_000, deps: ExecDeps = defaultExecDeps()) {
    if (!gymCaseEnabled()) return [];
    const rows = await prisma.gymComplaintCase.findMany({ where: { execStatus: 'EXECUTING', updatedAt: { lt: new Date(Date.now() - olderThanMs) } }, select: { id: true }, take: 50 });
    const out: Array<{ caseId: string; result: unknown }> = [];
    for (const r of rows) {
      try {
        out.push({ caseId: r.id, result: await complaintCaseExecutionService.reconcileExecution(actor, r.id, deps) });
      } catch (e: any) {
        out.push({ caseId: r.id, result: { error: String(e?.code ?? e?.message ?? 'ERROR') } });
      }
    }
    return out;
  },
};

export type { CaseStatus, Tx };
