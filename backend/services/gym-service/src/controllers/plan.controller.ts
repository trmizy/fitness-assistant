import { Request, Response } from 'express';
import { planService } from '../services/plan.service';
import { gymService } from '../services/gym.service';
import { principalId } from '../middleware/partner-context.middleware';
import { requirePubliclyVisibleGym, findTemporarilyClosedDetailGym } from '../services/gym-public';

export const planController = {
  /**
   * Công khai — tới từ trang của một chi nhánh cụ thể, nhưng gói thuộc BRAND của nó, nên hàm này phân giải brandId của
   * chi nhánh và liệt kê thứ cả brand bán. Gym không có brand (gym đơn lẻ cũ, có từ trước mô hình một-chủ-một-brand)
   * đơn giản là không có gì để liệt kê.
   */
  async listPublic(req: Request, res: Response) {
    // C2-03 (nhất quán với B43): chi nhánh TEMPORARILY_CLOSED có trang chi tiết truy cập được, nên trang gói của nó trả
    // 200 KHÔNG có gói + trạng thái đóng (không gì mua được — bản thân việc mua vẫn bị chặn ở server).
    const closed = await findTemporarilyClosedDetailGym(req.params.gymId);
    if (closed) {
      res.json({
        success: true,
        data: [],
        meta: { purchasable: false, operationalStatus: closed.operationalStatus, closureReason: closed.closureReason, expectedReopenAt: closed.expectedReopenAt },
      });
      return;
    }
    // Listing Management B1: mọi chi nhánh khác không hiển thị công khai thì không có trang gói công khai — 404, không
    // phải danh sách rỗng.
    if (!(await requirePubliclyVisibleGym(req, res))) return;
    const brandId = await gymService.getBrandIdForGym(req.params.gymId);
    const plans = brandId ? await planService.listActiveByBrand(brandId) : [];
    res.json({ success: true, data: plans });
  },

  async create(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      const plan = await planService.createPlan(req.params.brandId, ownerId, req.body);
      res.status(201).json({ success: true, data: plan });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },

  async listOwned(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      const plans = await planService.listOwnedPlans(req.params.brandId, ownerId);
      res.json({ success: true, data: plans });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },

  async update(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      const plan = await planService.updatePlan(req.params.brandId, req.params.planId, ownerId, req.body);
      res.json({ success: true, data: plan });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },
};
