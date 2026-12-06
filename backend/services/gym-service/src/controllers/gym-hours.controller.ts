import { Request, Response } from 'express';
import { gymHoursService } from '../services/gym-hours.service';
import { gymService } from '../services/gym.service';
import { principalId } from '../middleware/partner-context.middleware';

function fail(res: Response, e: any) {
  res.status(e.status || 500).json({ success: false, error: { message: e.message || 'Đã có lỗi xảy ra' } });
}

/**
 * GYM_BRANCH_FORM_SPEC.md, Phase 2 — Bước 3 "Giờ mở cửa". §74: sửa tự do dù chi nhánh còn là bản nháp hay đã duyệt —
 * một cặp route phục vụ cả hai.
 */
export const gymHoursController = {
  async get(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      await gymService.getOwnedGym(req.params.id, ownerId);
      const hours = await gymHoursService.getHours(req.params.id);
      res.json({ success: true, data: hours });
    } catch (e: any) {
      fail(res, e);
    }
  },

  async set(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      const days = req.body?.days;
      if (!Array.isArray(days)) {
        res.status(400).json({ success: false, error: { message: 'days phải là một mảng 7 ngày' } });
        return;
      }
      const hours = await gymHoursService.setHours(req.params.id, ownerId, days);
      res.json({ success: true, data: hours });
    } catch (e: any) {
      fail(res, e);
    }
  },

  /**
   * GYM_BRANCH_FORM_SPEC.md, Phase 6 — workspace duyệt của admin. Không kiểm quyền sở hữu — admin duyệt mọi gym; bản
   * thân getHours chưa bao giờ phụ thuộc vào nó.
   */
  async getForAdmin(req: Request, res: Response) {
    try {
      const hours = await gymHoursService.getHours(req.params.id);
      res.json({ success: true, data: hours });
    } catch (e: any) {
      fail(res, e);
    }
  },
};
