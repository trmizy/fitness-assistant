import { Request, Response } from 'express';
import { principalId } from '../middleware/partner-context.middleware';
import { hasPermission } from '../services/partner-permissions';
import { gymStatsService } from '../services/gym-stats.service';

export const gymStatsController = {
  /**
   * GET /owner/gyms/:gymId/stats?from=YYYY-MM-DD&to=YYYY-MM-DD — số liệu KPI cho dashboard chủ gym (xem
   * gym-stats.service.ts). Cổng của route là any-of (checkin.list | membership.full | membership.sales); mỗi khối của
   * câu trả lời chỉ được đưa vào nếu vai trò có quyền của endpoint lân cận lộ cùng dữ liệu đó, nếu không là null.
   */
  async get(req: Request, res: Response) {
    try {
      const role = req.partner!.role;
      const visibility = {
        checkins: hasPermission(role, 'checkin.list'),
        memberships: hasPermission(role, 'membership.full') || hasPermission(role, 'membership.sales'),
      };
      const data = await gymStatsService.getStats(req.params.gymId, principalId(req), { from: req.query.from, to: req.query.to }, visibility);
      res.json({ success: true, data });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { ...(e.code ? { code: e.code } : {}), message: e.message } });
    }
  },
};
