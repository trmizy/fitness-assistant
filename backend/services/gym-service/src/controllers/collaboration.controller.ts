import { Request, Response } from 'express';
import { collaborationService } from '../services/collaboration.service';
import { assertInvitablePt } from '../services/pt-eligibility.service';
import { principalId } from '../middleware/partner-context.middleware';
import { partnerGuard } from '../services/partner-guard.service';
import { withCollaborationLifecycle } from '../services/collaboration-lifecycle';

/**
 * Cả hai phía của một cuộc đàm phán dùng chung controller này. Phía nào đang thao tác không bao giờ lấy từ body — nó
 * được cố định bởi route mà request đến (pt.routes.ts mount các handler phía PT, owner.routes.ts mount các handler phía
 * GYM dưới `/owner`). Tin một trường trong body sẽ cho phép người gọi tự nhận là "gym" trên chính đề xuất của PT.
 */

function err(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

/**
 * Vòng 4 / Phase E3 — ngày hết thông báo trước (tùy chọn) cho terminate(). Bỏ trống/rỗng nghĩa là có hiệu lực ngay (mặc
 * định không đổi); giá trị không parse được là 400, không lặng lẽ rơi về "ngay lập tức" — người gọi gõ một ngày thật
 * không có ý "ngay bây giờ".
 */
function parseEffectiveAt(raw: unknown): Date | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const date = new Date(raw as string);
  if (Number.isNaN(date.getTime())) throw err('effectiveAt không hợp lệ', 400);
  return date;
}

export const collaborationController = {
  // PT đề xuất với một gym — POST /gyms/:gymId/collaborations
  async proposeAsPt(req: Request, res: Response) {
    try {
      const ptUserId = req.user!.userId;
      const { ptRate, gymRate, platformRate, note } = req.body;
      const row = await collaborationService.propose({
        gymId: req.params.gymId,
        ptUserId,
        proposedBy: 'PT',
        ptRate,
        gymRate,
        platformRate,
        note,
      });
      res.status(201).json({ success: true, data: row });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { ...(typeof e.code === 'string' ? { code: e.code } : {}), message: e.message } });
    }
  },

  // Chủ gym mời một PT — POST /owner/gyms/:gymId/collaborations
  async proposeAsGym(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      const { ptUserId: rawPtUserId, ptRate, gymRate, platformRate, note } = req.body;
      if (!rawPtUserId) {
        res.status(400).json({ success: false, error: { message: 'ptUserId is required' } });
        return;
      }
      const ptUserId = String(rawPtUserId).trim();
      // Cùng cổng phân quyền mà chính propose() sẽ áp cho một phản hồi — kiểm trước ở đây vì propose() không tự kiểm
      // quyền sở hữu gym với actor GYM.
      await collaborationService.assertParty({ gymId: req.params.gymId, ptUserId }, 'GYM', ownerId);
      // N13E-03: chỉ nhận huấn luyện viên thật, đang hoạt động (sai định dạng UUID -> 400, không tồn tại -> 404, không
      // phải PT / bị khóa -> 422); đặt sau cổng quyền sở hữu nên không thành công cụ dò cho người lạ.
      await assertInvitablePt(ptUserId);
      // Phase 5 mục 5.1 — "Cộng tác PT mới ❌ dừng" khi đối tác bị tạm khoá/chấm dứt; hợp
      // tác đang chạy (ACCEPTED trước đó) không bị đụng tới ở đây.
      await partnerGuard.assertAcceptsNewMoney(ownerId);
      const row = await collaborationService.propose({
        gymId: req.params.gymId,
        ptUserId,
        proposedBy: 'GYM',
        ptRate,
        gymRate,
        platformRate,
        note,
      });
      res.status(201).json({ success: true, data: row });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { ...(typeof e.code === 'string' ? { code: e.code } : {}), message: e.message } });
    }
  },

  async respondAsPt(req: Request, res: Response) {
    try {
      const ptUserId = req.user!.userId;
      const { action, ptRate, gymRate, platformRate, note } = req.body;
      const row = await collaborationService.respond({
        collaborationId: req.params.id,
        actor: 'PT',
        actorUserId: ptUserId,
        action,
        ptRate,
        gymRate,
        platformRate,
        note,
      });
      res.json({ success: true, data: row });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { ...(typeof e.code === 'string' ? { code: e.code } : {}), message: e.message } });
    }
  },

  async respondAsGym(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      const { action, ptRate, gymRate, platformRate, note } = req.body;
      const row = await collaborationService.respond({
        collaborationId: req.params.id,
        actor: 'GYM',
        actorUserId: ownerId,
        action,
        ptRate,
        gymRate,
        platformRate,
        note,
      });
      res.json({ success: true, data: row });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { ...(typeof e.code === 'string' ? { code: e.code } : {}), message: e.message } });
    }
  },

  async terminateAsPt(req: Request, res: Response) {
    try {
      const effectiveAt = parseEffectiveAt(req.body?.effectiveAt);
      const row = await collaborationService.terminate(req.params.id, 'PT', req.user!.userId, effectiveAt);
      res.json({ success: true, data: withCollaborationLifecycle(row) });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { ...(typeof e.code === 'string' ? { code: e.code } : {}), message: e.message } });
    }
  },

  async terminateAsGym(req: Request, res: Response) {
    try {
      const effectiveAt = parseEffectiveAt(req.body?.effectiveAt);
      const row = await collaborationService.terminate(req.params.id, 'GYM', principalId(req), effectiveAt);
      res.json({ success: true, data: withCollaborationLifecycle(row) });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { ...(typeof e.code === 'string' ? { code: e.code } : {}), message: e.message } });
    }
  },

  // Dùng chung cho cả hai vai trò (route cho PT và GYM_OWNER) — rẽ nhánh theo người đang gọi chứ không theo tiền tố
  // URL, nên cả hai cùng đến GET /me/collaborations.
  async listMine(req: Request, res: Response) {
    const list =
      req.user!.role === 'GYM_OWNER'
        ? await collaborationService.listFor({ ownerId: principalId(req) })
        : await collaborationService.listFor({ ptUserId: req.user!.userId });
    res.json({ success: true, data: list });
  },

  // GET /pt/:ptUserId/gyms — công khai: các gym mà huấn luyện viên này có thỏa thuận chia doanh thu đã chấp nhận, cho ô
  // chọn "bạn tập ở đâu?" phía client.
  async listAcceptedGymsForPt(req: Request, res: Response) {
    const list = await collaborationService.listAcceptedGymsForPt(req.params.ptUserId);
    res.json({ success: true, data: list });
  },

  // GET /internal/collaborations/active — user-service lấy bảng tỷ lệ của một hợp đồng tại đây.
  async internalActiveRates(req: Request, res: Response) {
    const { gymId, ptUserId } = req.query;
    if (typeof gymId !== 'string' || typeof ptUserId !== 'string') {
      res.status(400).json({ success: false, error: { message: 'gymId and ptUserId are required' } });
      return;
    }
    const rates = await collaborationService.activeRates(gymId, ptUserId);
    if (!rates) {
      res.status(404).json({ success: false, error: { code: 'NO_ACTIVE_COLLABORATION' } });
      return;
    }
    res.json({ success: true, data: rates });
  },
};
