import { prisma } from '../../repositories/prisma';
import { userClient } from '../../clients/user.client';
import { caseError, notFoundCase } from './errors';
import { assertAdmin, assertNotParty, assertRealAdmin, lockCase, mutate, notifyMember, priorRefundFacts, recollectSystemEvidence, requireUuid, toJson, type Actor } from './case.service';
import { appealWindow, canTransition, type CaseStatus } from './rules';

/**
 * A1 (chủ dự án duyệt) — KHÁNG NGHỊ của một case gym. Các quy tắc, đều được ép ở đây và bởi database:
 *   ai       HỘI VIÊN đã gửi khiếu nại, MỘT LẦN cho mỗi case (UNIQUE case_id). Gym không bao giờ kháng nghị; trong lúc kháng nghị nó chỉ thêm được bằng chứng / giải trình (C10). Không ai khác nộp được.
 *   khi nào  chỉ case ĐÃ KẾT LUẬN (DECISION_APPROVED + BUSINESS_DONE), trong 14 ngày kể từ thông báo kết luận HỢP LỆ (thông báo user-service đã nhận). Chưa từng ghi thông báo hợp lệ thì cửa sổ chưa bắt đầu.
 *   cách nào case mở lại thành APPEAL_REVIEW không có người điều tra. Sau đó một người xét ĐỘC LẬP được gán: admin thật đang hoạt động, không phải hội viên, không liên quan tới gym / brand, và chưa từng có vai trò nào trước đó trong case này (người điều tra, đánh giá, tác giả finding, người đề xuất, người duyệt, người thực thi, người mở).
 *   kết quả  người xét làm việc ở các bước thường; finding mới tham chiếu finding cũ (supersedes_id, do recordFinding đặt); đề xuất mới cần người duyệt khác (bốn mắt). Tiền CHỈ chuyển qua đường execute -> refundByAdmin có sẵn, mà guard của nó cần membership ACTIVE, nên kháng nghị không bao giờ hoàn hai lần và không bao giờ đảo ngược khoản hoàn đã xảy ra (không có đảo ngược tự động; việc đó vẫn là của con người).
 *   không bao giờ tự động: nộp, gán, quyết định và thực thi đều là lời gọi tường minh.
 */
export const appealService = {
  async fileAppeal(actor: Actor, caseId: string, b: { reason: string }, idempotencyKey?: string) {
    requireUuid(caseId);
    const r = await mutate({
      actor,
      action: 'APPEAL_FILED',
      scope: caseId,
      idempotencyKey,
      body: b,
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        if (c.reporterUserId !== actor.id) throw notFoundCase(); // a case the user did not file does not exist for them
        const existing = await ctx.tx.gymCaseAppeal.findUnique({ where: { caseId: c.id } });
        if (existing) throw caseError(409, 'APPEAL_ALREADY_USED', 'Hồ sơ này đã có một kháng nghị. Mỗi hồ sơ chỉ được kháng nghị một lần');
        if (c.status !== 'DECISION_APPROVED' || c.execStatus !== 'BUSINESS_DONE') {
          throw caseError(409, 'APPEAL_NOT_AVAILABLE', 'Chỉ kháng nghị được khi hồ sơ đã có kết luận cuối cùng', { status: c.status, execStatus: c.execStatus });
        }
        const notice = await ctx.tx.gymCaseNotice.findFirst({ where: { caseId: c.id, kind: 'CONCLUSION', recipientRole: 'MEMBER', delivered: true }, orderBy: { createdAt: 'desc' } });
        const win = appealWindow(notice?.createdAt ?? null, new Date());
        if (!win.open) throw caseError(409, 'APPEAL_WINDOW_CLOSED', 'Đã quá 14 ngày kể từ khi bạn nhận thông báo kết luận nên không kháng nghị được nữa', { noticeAt: notice!.createdAt, closedAt: win.closesAt });
        const finding = await ctx.tx.gymCaseFinding.findFirst({ where: { caseId: c.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } });
        if (!finding) throw caseError(409, 'FINDING_REQUIRED', 'Hồ sơ chưa có kết luận để kháng nghị');
        // B1: sweep chi trả quyết định "giữ hay giải phóng" dưới cùng khóa dòng này, nên việc mở lại không thể lọt vào
        // giữa lần kiểm và lần giải phóng của nó.
        if (c.membershipId) await ctx.tx.$queryRaw`SELECT id FROM gym_membership_contracts WHERE id = ${c.membershipId} FOR UPDATE`;
        if (!canTransition(c.status as CaseStatus, 'APPEAL_REVIEW')) throw caseError(409, 'CASE_STATE_NOT_ALLOWED', 'Trạng thái hiện tại của hồ sơ không cho phép thao tác này');
        const appeal = await ctx.tx.gymCaseAppeal.create({ data: { caseId: c.id, filedBy: actor.id, reason: b.reason, noticeAt: notice?.createdAt ?? null, reviewedFindingId: finding.id } });
        try {
          const moved = await ctx.tx.gymComplaintCase.updateMany({
            where: { id: c.id, version: c.version, status: 'DECISION_APPROVED' },
            data: { status: 'APPEAL_REVIEW', investigatorId: null, version: { increment: 1 } },
          });
          if (moved.count !== 1) throw caseError(409, 'CASE_VERSION_CONFLICT', 'Hồ sơ vừa được cập nhật bởi người khác. Vui lòng tải lại rồi thử lại');
        } catch (e: any) {
          if (e?.code === 'P2002') throw caseError(409, 'CASE_ALREADY_OPEN', 'Gói hội viên này đang có hồ sơ khác chưa kết thúc nên chưa mở lại hồ sơ để kháng nghị được');
          throw e;
        }
        ctx.transitions.push({ from: 'DECISION_APPROVED', to: 'APPEAL_REVIEW', note: b.reason });
        return { caseId: c.id, result: { id: appeal.id, status: 'FILED', caseId: c.id, windowClosesAt: win.closesAt }, note: b.reason };
      },
    });
    if (!r.replayed) {
      await notifyMember({ id: caseId, reporterUserId: actor.id }, 'Kháng nghị của bạn đã được tiếp nhận. Gymini sẽ giao một người độc lập xem xét lại, không có kết quả nào được tự động thay đổi.', 'GYM_COMPLAINT_CASE_APPEAL_FILED', 'APPEAL');
      await userClient.notifyAdmins({ id: `gym-case-appeal:${caseId}`, text: 'Có một kháng nghị hồ sơ khiếu nại phòng gym cần giao người xem xét lại độc lập.', eventType: 'GYM_COMPLAINT_CASE_APPEAL_FILED', entityType: 'GYM_COMPLAINT_CASE', entityId: caseId });
    }
    return r;
  },

  /** Id của mọi người từng có vai trò trước đó trong case này: không ai trong số họ được xét kháng nghị của nó. */
  async priorParticipants(caseId: string): Promise<Set<string>> {
    const ids = new Set<string>();
    const c = await prisma.gymComplaintCase.findUnique({ where: { id: caseId }, select: { createdBy: true, investigatorId: true } });
    if (c?.createdBy) ids.add(c.createdBy);
    if (c?.investigatorId) ids.add(c.investigatorId);
    const [proposals, approvals, findings, assessments, executions, events] = await Promise.all([
      prisma.gymCaseProposal.findMany({ where: { caseId }, select: { proposerId: true } }),
      prisma.gymCaseApproval.findMany({ where: { proposal: { caseId } }, select: { approverId: true } }),
      prisma.gymCaseFinding.findMany({ where: { caseId }, select: { recordedBy: true } }),
      prisma.gymCaseAssessment.findMany({ where: { caseId }, select: { assessorId: true } }),
      prisma.gymCaseExecution.findMany({ where: { caseId }, select: { actorUserId: true } }),
      prisma.gymCaseEvent.findMany({ where: { caseId, action: { in: ['INVESTIGATOR_ASSIGNED', 'CLAIM_RECORDED', 'EVIDENCE_CHANGE_ACK', 'EVIDENCE_RECOLLECTED'] } }, select: { actorUserId: true } }),
    ]);
    for (const p of proposals) ids.add(p.proposerId);
    for (const a of approvals) ids.add(a.approverId);
    for (const f of findings) ids.add(f.recordedBy);
    for (const a of assessments) ids.add(a.assessorId);
    for (const x of executions) ids.add(x.actorUserId);
    for (const e of events) ids.add(e.actorUserId);
    ids.delete('system');
    return ids;
  },

  async assignReviewer(actor: Actor, caseId: string, reviewerId: string | undefined, idempotencyKey?: string) {
    assertAdmin(actor);
    requireUuid(caseId);
    const target = reviewerId ?? actor.id;
    await assertRealAdmin(target, actor);
    return mutate({
      actor,
      action: 'APPEAL_REVIEWER_ASSIGNED',
      scope: caseId,
      idempotencyKey,
      body: { reviewerId: target },
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        if (c.status !== 'APPEAL_REVIEW') throw caseError(409, 'CASE_STATE_NOT_ALLOWED', 'Hồ sơ không ở bước chờ giao người xem xét kháng nghị', { status: c.status });
        const appeal = await ctx.tx.gymCaseAppeal.findUnique({ where: { caseId: c.id } });
        if (!appeal || appeal.status !== 'FILED') throw caseError(409, 'APPEAL_NOT_AVAILABLE', 'Kháng nghị này đã được giao người xem xét');
        await assertNotParty(ctx.tx, c, target);
        if (target === appeal.filedBy) throw caseError(403, 'REVIEWER_NOT_INDEPENDENT', 'Người xem xét kháng nghị không được là người kháng nghị');
        const prior = await appealService.priorParticipants(c.id);
        if (prior.has(target)) throw caseError(403, 'REVIEWER_NOT_INDEPENDENT', 'Người xem xét kháng nghị phải độc lập: không được từng tham gia xử lý hồ sơ này');
        const now = new Date();
        await ctx.tx.gymCaseAppeal.update({ where: { caseId: c.id }, data: { status: 'REVIEWING', reviewerId: target, assignedAt: now } });
        const moved = await ctx.tx.gymComplaintCase.updateMany({
          where: { id: c.id, version: c.version, status: 'APPEAL_REVIEW' },
          data: { status: 'ASSESSING', investigatorId: target, version: { increment: 1 } },
        });
        if (moved.count !== 1) throw caseError(409, 'CASE_VERSION_CONFLICT', 'Hồ sơ vừa được cập nhật bởi người khác. Vui lòng tải lại rồi thử lại');
        ctx.transitions.push({ from: 'APPEAL_REVIEW', to: 'ASSESSING', note: 'giao người xem xét kháng nghị độc lập' });
        // N15A-06: sau khoản hoàn đã thực thi, membership đã đổi bởi chính khoản hoàn (CANCELLED, đã kết thúc, chi trả
        // đã giải phóng). Thu thập lại bằng chứng hệ thống NGAY BÂY GIỜ để snapshot đề xuất của người xét đã chứa nó
        // (không có vòng EVIDENCE_CHANGED lúc duyệt) và giữ các đánh giá trước trừ khi có gì đổi NGOÀI tác động của
        // chính khoản hoàn.
        let recollect: { changed: string[]; material: boolean } | undefined;
        if (await priorRefundFacts(ctx.tx, c.id)) {
          const r = await recollectSystemEvidence(ctx.tx, c);
          recollect = { changed: r.changed, material: r.material };
          if (r.changed.length > 0) {
            await ctx.tx.gymCaseEvent.create({
              data: {
                caseId: c.id,
                actorUserId: 'system',
                actorRole: 'SYSTEM',
                action: 'EVIDENCE_RECOLLECTED',
                note: r.material
                  ? `tự động thu lại bằng chứng hệ thống khi giao người xét kháng nghị: ${r.changed.length} nguồn thay đổi, có thay đổi ngoài tác động của khoản hoàn nên cần đánh giá lại`
                  : `tự động thu lại bằng chứng hệ thống khi giao người xét kháng nghị: ${r.changed.length} nguồn thay đổi do chính khoản hoàn đã thực hiện, giữ nguyên các đánh giá trước`,
                payload: toJson({ automatic: true, changed: r.changed, material: r.material, materialSources: r.materialSources }),
              },
            });
          }
        }
        return { caseId: c.id, result: { reviewerId: target, status: 'ASSESSING', ...(recollect ? { evidenceRecollected: recollect.changed.length, materialEvidenceChange: recollect.material } : {}) }, note: target };
      },
    });
  },
};
