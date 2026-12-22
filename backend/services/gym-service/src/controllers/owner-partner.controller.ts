import { Request, Response } from 'express';
import { partnerService } from '../services/partner.service';
import { partnerInvitationService } from '../services/partner-invitation.service';
import { partnerRepository } from '../repositories/partner.repository';
import { authClient } from '../clients/auth.client';
import { principalId } from '../middleware/partner-context.middleware';
import { resolveFrontendUrl } from '../config/frontend-url';
import { inviteSubject } from '../services/partner-invitation-mail';
import { brandRepository } from '../repositories/brand.repository';

const ROLE_EMAIL_LABEL: Record<string, string> = {
  MANAGER: 'quản lý chi nhánh',
  RECEPTIONIST: 'lễ tân',
  ACCOUNTANT: 'kế toán (chỉ xem)',
};

/** Tên thương hiệu (hoặc tên pháp lý khi chưa đặt tên thương hiệu) để người được mời biết mời vào đâu. Lỗi tra cứu không được chặn việc gửi thư. */
async function venueNameOf(partnerId: string): Promise<string | null> {
  try {
    const partner = await partnerRepository.findPartnerById(partnerId);
    if (!partner) return null;
    const brand = partner.brandId ? await brandRepository.findById(partner.brandId) : null;
    return brand?.name?.trim() || partner.legalName?.trim() || null;
  } catch {
    return null;
  }
}

function fail(res: Response, e: any) {
  res.status(e.status || 500).json({ success: false, error: { ...(typeof e.code === 'string' ? { code: e.code } : {}), message: e.message || 'Đã có lỗi xảy ra' } });
}

/** Host của link mời — cùng quy tắc với partner.controller.ts: header tin cậy của gateway, không
 *  bao giờ x-public-base-url (giả mạo được qua X-Forwarded-Host). */
function appBaseUrl(req: Request): string {
  // Cùng lý do: chỉ tin header khi request đi qua gateway (khớp secret nội bộ).
  const secret = req.headers['x-gateway-secret'];
  const fromGateway =
    (Array.isArray(secret) ? secret[0] : secret) ===
    (process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production');
  const header = fromGateway ? req.headers['x-trusted-web-origin'] : undefined;
  const raw = Array.isArray(header) ? header[0] : header;
  return (raw || resolveFrontendUrl()).replace(/\/$/, '');
}

/**
 * Phase 3 mục 3.2 — chủ sở hữu tự quản lý người quản lý chi nhánh của MÌNH, không cần
 * admin. Mọi hàm ở đây phải tự kiểm `X.partnerId === req.partner!.partnerId` trước khi
 * đụng vào bất cứ thứ gì — requirePartnerOwner chỉ chứng minh "là chủ sở hữu MỘT đối tác
 * nào đó", không chứng minh "đối tượng này thuộc đúng đối tác của họ".
 */
export const ownerPartnerController = {
  async listAccounts(req: Request, res: Response) {
    const accounts = await partnerService.listAccounts(req.partner!.partnerId!);
    const identities = await Promise.all(
      accounts.map(async (a) => {
        try {
          return { accountId: a.id, ...(await authClient.getUser(a.userId)) };
        } catch {
          return { accountId: a.id, id: a.userId, email: null, firstName: null, lastName: null, isActive: null };
        }
      }),
    );
    res.json({ success: true, data: accounts.map((a) => ({ ...a, identity: identities.find((i) => i.accountId === a.id) })) });
  },

  async revokeAccount(req: Request, res: Response) {
    try {
      const target = await partnerRepository.findAccountById(req.params.accountId);
      if (!target || target.partnerId !== req.partner!.partnerId) {
        throw Object.assign(new Error('Không tìm thấy tài khoản trong đối tác của bạn'), { status: 404 });
      }
      if (target.role === 'OWNER') {
        throw Object.assign(new Error('Không thu hồi được tài khoản chủ sở hữu — chuyển quyền sở hữu trước nếu cần đổi chủ'), { status: 403 });
      }
      const account = await partnerService.revokeAccount(target.id, principalId(req), req.body?.reason);
      await authClient.revokeSessions(account.userId).catch(() => null);
      res.json({ success: true, data: account });
    } catch (e: any) {
      fail(res, e);
    }
  },

  async listInvitations(req: Request, res: Response) {
    const invitations = await partnerInvitationService.listForPartner(req.partner!.partnerId!);
    res.json({ success: true, data: invitations });
  },

  async inviteManager(req: Request, res: Response) {
    try {
      // `role` mặc định MANAGER để client cũ (chỉ gửi email + scopedGymIds) chạy y như trước.
      const { email, scopedGymIds, role = 'MANAGER' } = req.body ?? {};
      const { invitation, rawToken } = await partnerService.inviteStaff(
        req.partner!.partnerId!,
        principalId(req),
        { email, role, scopedGymIds },
        principalId(req),
        req.user?.email,
      );
      const link = `${appBaseUrl(req)}/partner/invite/${rawToken}`;
      const label = ROLE_EMAIL_LABEL[invitation.role] ?? 'thành viên';
      const venueName = await venueNameOf(req.partner!.partnerId!);
      const emailed = await authClient.sendEmail({
        to: invitation.email,
        subject: inviteSubject(label, venueName),
        text: `Bạn được mời làm ${label}${venueName ? ` tại ${venueName}` : ''}. Mở liên kết sau để tự đặt mật khẩu:\n\n${link}\n\nHiệu lực đến ${invitation.expiresAt.toLocaleString('vi-VN')}.`,
      });
      res.status(201).json({ success: true, data: { invitation, inviteLink: link, emailSent: emailed } });
    } catch (e: any) {
      fail(res, e);
    }
  },

  async resendInvitation(req: Request, res: Response) {
    try {
      const existing = await partnerRepository.findInvitationById(req.params.id);
      if (!existing || existing.partnerId !== req.partner!.partnerId) {
        throw Object.assign(new Error('Không tìm thấy thư mời'), { status: 404 });
      }
      const { invitation, rawToken } = await partnerInvitationService.resendInvitation(req.params.id, principalId(req));
      const link = `${appBaseUrl(req)}/partner/invite/${rawToken}`;
      // Cùng nhãn vai trò với lần mời đầu (trước đây luôn ghi "quản lý chi nhánh", kể cả khi mời lễ tân/kế toán).
      const label = ROLE_EMAIL_LABEL[invitation.role] ?? 'thành viên';
      const venueName = await venueNameOf(req.partner!.partnerId!);
      const emailed = await authClient.sendEmail({
        to: invitation.email,
        subject: inviteSubject(label, venueName, true),
        text: `Liên kết mới để làm ${label}${venueName ? ` tại ${venueName}` : ''}:\n\n${link}\n\nHiệu lực đến ${invitation.expiresAt.toLocaleString('vi-VN')}.`,
      });
      res.json({ success: true, data: { invitation, inviteLink: link, emailSent: emailed } });
    } catch (e: any) {
      fail(res, e);
    }
  },

  async revokeInvitation(req: Request, res: Response) {
    try {
      const existing = await partnerRepository.findInvitationById(req.params.id);
      if (!existing || existing.partnerId !== req.partner!.partnerId) {
        throw Object.assign(new Error('Không tìm thấy thư mời'), { status: 404 });
      }
      const invitation = await partnerInvitationService.revokeInvitation(req.params.id, principalId(req));
      res.json({ success: true, data: invitation });
    } catch (e: any) {
      fail(res, e);
    }
  },
};
