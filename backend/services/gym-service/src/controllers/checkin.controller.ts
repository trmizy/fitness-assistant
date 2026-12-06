import { Request, Response } from 'express';
import { logger } from '@gym-coach/shared';
import { checkinService } from '../services/checkin.service';
import { ptCheckinService } from '../services/pt-checkin.service';
import { principalId } from '../middleware/partner-context.middleware';
import { checkinsFor } from '../services/staff-views';
import { frontDeskService } from '../services/front-desk.service';
import { resolveDisplayNames } from '../services/display-name.service';

// Kết quả check-in có kiểu -> mã HTTP; UI hiện thông báo thân thiện theo từng mã.
const CODE_STATUS: Record<string, number> = {
  INVALID_TOKEN: 400,
  TOKEN_EXPIRED: 400,
  NO_MEMBERSHIP: 403,
  NOT_ACTIVE: 409,
  VISIT_LIMIT_REACHED: 409,
  TOO_SOON: 429,
  // Từng thiếu: đường hội viên ném GYM_NOT_ACTIVE (409) nhưng không có dòng ở đây nên trả { error: { message } } không
  // có mã, app không hiện được thông báo thân thiện.
  GYM_NOT_ACTIVE: 409,
  // Phase 2 — PT check-in (route riêng; đường hội viên không bao giờ phát ra các mã này).
  GYM_NOT_FOUND: 404,
  PT_NOT_FOUND: 403,
  NOT_A_PT: 403,
  PT_RESTRICTED: 403,
  PT_BANNED: 403,
  PT_NO_QUALIFYING_SESSION: 403,
  PT_SESSION_CHECK_UNAVAILABLE: 503,
};

export const checkinController = {
  /** Chủ gym: lấy mã QR để hiển thị ở quầy lễ tân. */
  async getGymQr(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      const data = await checkinService.getGymQr(req.params.gymId, ownerId);
      return res.json({ success: true, data });
    } catch (e: any) {
      return res.status(e.status || 500).json({ success: false, error: { ...(e.code ? { code: e.code } : {}), ...(e.expectedReopenAt ? { expectedReopenAt: e.expectedReopenAt } : {}), message: e.message } });
    }
  },

  /** Hội viên: quét QR của gym — ghi lượt đến và trả lại thông tin quầy lễ tân dùng để đối chiếu. */
  async checkInByScan(req: Request, res: Response) {
    try {
      const clientId = req.user!.userId;
      const { token } = req.body ?? {};
      if (!token) return res.status(400).json({ success: false, error: { code: 'INVALID_TOKEN' } });
      const data = await checkinService.checkInByGymToken(clientId, token);
      return res.status(201).json({ success: true, data });
    } catch (e: any) {
      const status = CODE_STATUS[e.message];
      if (status) return res.status(status).json({ success: false, error: { code: e.message, ...(e.expectedReopenAt ? { expectedReopenAt: e.expectedReopenAt } : {}) } });
      logger.error(e, 'checkin scan error');
      return res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },

  /**
   * PT: quét QR của chi nhánh. Danh tính lấy từ phiên (chỉ vai trò PT, được ép ở route). Idempotent theo (chi nhánh,
   * PT, ngày địa phương):
   * lần quét đầu, quét lại, quét đồng thời và retry mạng đều trả 200 với cùng id bản ghi. Mã lỗi có kiểu, không có văn
   * bản tự do khi từ chối.
   */
  async ptCheckInByScan(req: Request, res: Response) {
    try {
      const ptUserId = req.user!.userId;
      const { token } = req.body ?? {};
      if (!token || typeof token !== 'string') {
        return res.status(400).json({ success: false, error: { code: 'INVALID_TOKEN' } });
      }
      const data = await ptCheckinService.checkInByGymToken(ptUserId, token);
      return res.status(200).json({ success: true, data });
    } catch (e: any) {
      const status = CODE_STATUS[e.message];
      if (status) return res.status(status).json({ success: false, error: { code: e.message } });
      logger.error(e, 'pt checkin scan error');
      return res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },

  /** Chủ gym/quản lý: lượt vào của PT tại một chi nhánh (Q19) — không có danh tính khách hàng. */
  async listPtForGym(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      const list = await ptCheckinService.listForGym(req.params.gymId, ownerId);
      res.json({ success: true, data: list });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },

  async listForGym(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      const list = await checkinService.listForGym(req.params.gymId, ownerId);
      // Lễ tân chỉ nhận tên hiển thị (không clientId); chủ / quản lý nhận thêm tên hiển thị bên cạnh clientId
      // (N13E-12): tra tên ở đây, chỉ cho các vai trò đó.
      const wantsNames = req.partner?.role === 'RECEPTIONIST' || req.partner?.role === 'OWNER' || req.partner?.role === 'MANAGER';
      const names = wantsNames ? await resolveDisplayNames(list.map((c) => c.clientId)) : undefined;
      res.json({ success: true, data: req.partner ? checkinsFor(req.partner.role, list, names) : list });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },

  /** D15b: khách có lịch hẹn / đã check-in tại chi nhánh HÔM NAY - chỉ tên hiển thị. Chỉ đọc. */
  async frontDeskToday(req: Request, res: Response) {
    try {
      const data = await frontDeskService.todayClients(req.params.gymId, principalId(req));
      res.json({ success: true, data });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },

  /** D15b: PT đã check-in HÔM NAY tại chi nhánh (tên + giờ). Chỉ đọc. */
  async ptCheckinsToday(req: Request, res: Response) {
    try {
      const data = await frontDeskService.ptCheckinsToday(req.params.gymId, principalId(req));
      res.json({ success: true, data });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },

  async listForClient(req: Request, res: Response) {
    try {
      const list = await checkinService.listForClient(req.user!.userId);
      res.json({ success: true, data: list });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },
};
