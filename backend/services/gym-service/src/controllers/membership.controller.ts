import { Request, Response } from 'express';
import { logger } from '@gym-coach/shared';
import { membershipService, ADMIN_REFUND_REASONS, consumeMemberSearchQuota } from '../services/membership.service';
import { hasPermission } from '../services/partner-permissions';
import { principalId } from '../middleware/partner-context.middleware';
import { membershipsFor } from '../services/staff-views';
import { resolveDisplayNamesBatch } from '../services/display-name.service';

// Xem comment của helper giống hệt trong ai-service/controllers/personalized-service.controller.ts — cùng tín hiệu
// (header `Origin: http://localhost` cố định, không cổng, mà app Expo tự đặt tay ở các request checkout,
// frontend/mobile MOBILE_CHECKOUT), cùng mục đích (chọn return-URL của gateway); nhân đôi thay vì dùng chung vì
// backend/shared không hot-reload.
function detectPlatform(req: Request): 'web' | 'mobile' {
  return req.headers.origin === 'http://localhost' ? 'mobile' : 'web';
}

function publicBaseUrl(req: Request): string | undefined {
  const h = req.headers['x-public-base-url'];
  return typeof h === 'string' ? h : undefined;
}

/** Thông điệp tiếng Việt dự phòng cho các mã lỗi của payment-service mà thông điệp upstream chỉ là chính mã đó. */
const PAYMENT_ERROR_MESSAGES: Record<string, string> = {
  PROVIDER_NOT_CONFIGURED: 'Cổng thanh toán này chưa sẵn sàng — hãy chọn cổng thanh toán khác',
  GATEWAY_ERROR: 'Cổng thanh toán đang gặp sự cố, vui lòng thử lại hoặc chọn cổng khác',
  CHECKOUT_FAILED: 'Không tạo được giao dịch thanh toán, vui lòng thử lại hoặc chọn cổng khác',
};

/**
 * B24 — chỗ catch cuối của purchase / pay từng trả { error: { message } } nên làm rơi `code` mà payment-service đưa ra
 * (PROVIDER_NOT_CONFIGURED 400, GATEWAY_ERROR 502, ...). Nay giữ status, code và một thông điệp dễ đọc.
 */
function failBody(e: any) {
  const code: string | undefined = typeof e?.code === 'string' ? e.code : undefined;
  const message = code && (!e.message || e.message === code) ? (PAYMENT_ERROR_MESSAGES[code] ?? e.message ?? code) : e.message;
  return { success: false, error: { ...(code ? { code } : {}), message }, message };
}

export const membershipController = {
  async purchase(req: Request, res: Response) {
    try {
      const clientId = req.user!.userId;
      const { planId } = req.body;
      const provider = typeof req.body?.provider === 'string' ? req.body.provider.toUpperCase() : undefined;
      const referralCode = typeof req.body?.referralCode === 'string' ? req.body.referralCode.trim().toUpperCase() : undefined;
      const acknowledgedMultiGymWarning = req.body?.acknowledgedMultiGymWarning === true;
      const result = await membershipService.purchase(
        req.params.gymId,
        planId,
        clientId,
        provider,
        referralCode || undefined,
        acknowledgedMultiGymWarning,
        detectPlatform(req),
        publicBaseUrl(req),
      );
      return res.status(201).json({ success: true, data: result });
    } catch (e: any) {
      if (e.message === 'ALREADY_HAS_PENDING_MEMBERSHIP') {
        return res.status(409).json({
          success: false,
          error: { code: e.message, retryPaymentUrl: `/me/gym-memberships/${e.membershipId}/pay` },
        });
      }
      if (e.message === 'ALREADY_HAS_OPEN_MEMBERSHIP' || e.message === 'ALREADY_PAID') {
        return res.status(409).json({ success: false, error: { code: e.message } });
      }
      const referralErrors = [
        'REFERRAL_CODE_NOT_FOUND',
        'CANNOT_REFER_YOURSELF',
        'REFERRAL_NOT_APPLICABLE_AT_THIS_GYM',
        'REFERRAL_ONLY_FOR_FIRST_MEMBERSHIP',
      ];
      if (referralErrors.includes(e.message)) {
        return res.status(400).json({ success: false, error: { code: e.message } });
      }
      logger.error(e, 'membership purchase error');
      return res.status(e.status || 500).json(failBody(e));
    }
  },

  // A4: cảnh báo client trước khi xác nhận mua nếu họ đã có membership ACTIVE ở nơi khác — UI gọi trước khi hiện bước
  // xác nhận "Mua" cuối cùng.
  async warnOtherActiveMemberships(req: Request, res: Response) {
    const clientId = req.user!.userId;
    const warnings = await membershipService.warnOtherActiveMemberships(clientId, req.params.gymId);
    res.json({ success: true, data: warnings });
  },

  async pay(req: Request, res: Response) {
    try {
      const clientId = req.user!.userId;
      const provider = typeof req.body?.provider === 'string' ? req.body.provider.toUpperCase() : undefined;
      const result = await membershipService.retryPay(req.params.id, clientId, provider, detectPlatform(req), publicBaseUrl(req));
      return res.json({ success: true, data: result });
    } catch (e: any) {
      if (e.message === 'ALREADY_PAID') {
        return res.status(409).json({ success: false, error: { code: e.message } });
      }
      return res.status(e.status || 500).json(failBody(e));
    }
  },

  async cancel(req: Request, res: Response) {
    try {
      const clientId = req.user!.userId;
      const result = await membershipService.cancelPending(req.params.id, clientId);
      res.json({ success: true, data: result });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { ...(typeof e?.code === 'string' ? { code: e.code } : {}), message: e.message } });
    }
  },

  /**
   * Money-flow plan §2.4: client tự hủy membership ACTIVE của mình thì mất phần chưa dùng — đường này không còn hoàn
   * tiền nữa (việc đó nay là `refundByAdmin`, chỉ admin và ba lý do ngoại lệ).
   */
  async cancelActive(req: Request, res: Response) {
    try {
      const clientId = req.user!.userId;
      const result = await membershipService.cancelByClient(req.params.id, clientId);
      return res.json({ success: true, data: result });
    } catch (e: any) {
      if (e.code === 'MEMBERSHIP_CANCEL_DISABLED') {
        // B47: một lần từ chối được dự đoán trước, không phải lỗi cần log.
        return res.status(e.status || 409).json({ success: false, error: { code: e.code, message: e.message }, message: e.message });
      }
      logger.error(e, 'membership self-cancel error');
      return res.status(e.status || 500).json({ success: false, error: { code: typeof e?.code === 'string' ? e.code : e.message, message: e.message } });
    }
  },

  /** Hoàn tiền ngoại lệ, chỉ admin — xem membership.service.ts#refundByAdmin. */
  async refundByAdmin(req: Request, res: Response) {
    try {
      const adminId = req.user!.userId;
      const { reason } = req.body ?? {};
      if (!ADMIN_REFUND_REASONS.includes(reason)) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_REFUND_REASON', message: `reason must be one of: ${ADMIN_REFUND_REASONS.join(', ')}` },
        });
      }
      const result = await membershipService.refundByAdmin(req.params.id, adminId, reason);
      return res.json({ success: true, data: result });
    } catch (e: any) {
      if (typeof e.code === 'string' && e.status === 409 && e.code.startsWith('GYM_CASE_')) {
        // Q21: một lần từ chối có chủ đích (khoản hoàn sẽ né / mâu thuẫn với một Gym Case): mã ổn định, thông điệp
        // tiếng Việt, không ghi log lỗi.
        return res.status(409).json({ success: false, error: { code: e.code, message: e.message, ...(e.details === undefined ? {} : { details: e.details }) } });
      }
      logger.error(e, 'membership admin refund error');
      return res.status(e.status || 500).json({ success: false, error: { code: typeof e?.code === 'string' ? e.code : e.message, message: e.message } });
    }
  },

  /** Hàng đợi của admin — xem membership.service.ts#listPendingIssues (P0 cluster E2). */
  async listPendingIssues(_req: Request, res: Response) {
    const list = await membershipService.listPendingIssues();
    res.json({ success: true, data: list });
  },

  /** Admin thử lại thủ công — xem membership.service.ts#resolvePendingIssueByAdmin (P0 cluster E2). */
  async resolvePendingIssue(req: Request, res: Response) {
    try {
      const adminId = req.user!.userId;
      const result = await membershipService.resolvePendingIssueByAdmin(req.params.id, adminId);
      return res.json({ success: true, data: result });
    } catch (e: any) {
      logger.error(e, 'resolve pending-issue membership error');
      return res.status(e.status || 500).json({ success: false, error: { code: typeof e?.code === 'string' ? e.code : e.message, message: e.message } });
    }
  },

  async listForClient(req: Request, res: Response) {
    const clientId = req.user!.userId;
    const list = await membershipService.listForClient(clientId);
    res.json({ success: true, data: list });
  },

  async getForClient(req: Request, res: Response) {
    try {
      const clientId = req.user!.userId;
      const m = await membershipService.getForClient(req.params.id, clientId);
      res.json({ success: true, data: m });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },

  async listForOwner(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      if (req.query.q !== undefined) {
        // Tìm theo tên làm lộ danh tính nên cần quyền membership.full: kế toán (membership.sales) vẫn xem được danh
        // sách nhưng không tìm kiếm được.
        if (req.partner && !hasPermission(req.partner.role, 'membership.full')) {
          res.status(403).json({ success: false, error: { code: 'MEMBER_SEARCH_FORBIDDEN', message: 'MEMBER_SEARCH_FORBIDDEN' } });
          return;
        }
        consumeMemberSearchQuota(req.user!.userId);
      }
      // Phân trang kiểu cộng thêm: `data` vẫn là mảng thuần (caller cũ chạy như cũ); `meta` mang hasMore / nextCursor.
      const { items: list, meta } = await membershipService.listPageForOwner(req.params.gymId, ownerId, req.query as Record<string, unknown>);
      // D15: lễ tân thấy hạn/lượt, kế toán thấy doanh số (không có danh tính hội viên), chủ/quản lý thấy đủ.
      // N13I-04: tên hiển thị chỉ tra cho chủ / quản lý (xem đủ danh tính hội viên); lễ tân và kế toán không nhận tên.
      const role = req.partner?.role;
      const wantsNames = !role || role === 'OWNER' || role === 'MANAGER';
      const names = wantsNames ? await resolveDisplayNamesBatch(list.map((m: any) => m.clientId)) : undefined;
      if (!req.partner) {
        res.json({ success: true, data: list.map((m: any) => (names!.has(m.clientId) ? { ...m, clientName: names!.get(m.clientId) } : m)), meta });
        return;
      }
      res.json({ success: true, data: membershipsFor(req.partner.role, list, names), meta });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { ...(e.code ? { code: e.code } : {}), message: e.message } });
    }
  },
};
