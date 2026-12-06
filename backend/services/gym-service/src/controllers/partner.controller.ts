import { Request, Response } from 'express';
import { logger } from '@gym-coach/shared';
import { partnerService } from '../services/partner.service';
import { partnerInvitationService } from '../services/partner-invitation.service';
import { partnerAuditService } from '../services/partner-audit.service';
import { partnerRepository } from '../repositories/partner.repository';
import { authClient } from '../clients/auth.client';
import { gymRepository } from '../repositories/gym.repository';
import { brandRepository } from '../repositories/brand.repository';
import { resolveFrontendUrl } from '../config/frontend-url';


function fail(res: Response, e: any, fallback = 'Đã có lỗi xảy ra') {
  res.status(e.status || 500).json({ success: false, error: { message: e.message || fallback } });
}

/**
 * Link trong email. Ưu tiên x-trusted-web-origin: gateway chỉ gắn header này khi Origin của trình
 * duyệt qua được chính sách tin cậy CORS (và xoá mọi bản do client tự gửi), nên link vẫn theo kịp
 * IP LAN / tunnel hiện tại mà người gọi không tự chọn được host. Không có thì dùng FRONTEND_URL tĩnh.
 *
 * KHÔNG dùng x-public-base-url (như trước đây): host của nó lấy từ X-Forwarded-Host, ai gọi cũng
 * giả được — link mời/đặt lại mật khẩu mang token có thể bị lái sang tên miền lạ. Rủi ro ở đây thấp
 * hơn luồng tự phục vụ vì chỉ admin/chủ sở hữu kích hoạt được, nhưng token vẫn là credential sống.
 */
function appBaseUrl(req: Request): string {
  // Chỉ tin header khi request thật sự đi qua gateway: cổng của service này cũng được publish, gọi
  // thẳng vào đó thì ai cũng tự đặt được header.
  const secret = req.headers['x-gateway-secret'];
  const fromGateway =
    (Array.isArray(secret) ? secret[0] : secret) ===
    (process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production');
  const header = fromGateway ? req.headers['x-trusted-web-origin'] : undefined;
  const raw = Array.isArray(header) ? header[0] : header;
  return (raw || resolveFrontendUrl()).replace(/\/$/, '');
}

const PARTNER_STATUS_FILTER = ['PROSPECT', 'INVITED', 'ACTIVE', 'SUSPENDED', 'TERMINATED'] as const;
const PARTNER_VERIFICATION_FILTER = ['NOT_VERIFIED', 'IN_REVIEW', 'NEEDS_INFO', 'VERIFIED', 'REJECTED'] as const;
const INVALID = Symbol('invalid-filter');
/** undefined = không lọc (vắng mặt / rỗng); INVALID = có truyền nhưng không phải giá trị hợp lệ (hoặc truyền nhiều lần). */
function parseEnumFilter<T extends string>(raw: unknown, allowed: readonly T[]): T | undefined | typeof INVALID {
  if (raw === undefined || raw === '') return undefined;
  return typeof raw === 'string' && (allowed as readonly string[]).includes(raw) ? (raw as T) : INVALID;
}

export const partnerController = {
  // ── Danh sách + hồ sơ ─────────────────────────────────────────────────────
  async list(req: Request, res: Response) {
    // N-A-06: giá trị lọc không biết từng bị bỏ qua (200 với mọi partner); nay là 400. Vắng mặt hoặc rỗng = không lọc.
    const status = parseEnumFilter(req.query.status, PARTNER_STATUS_FILTER);
    const verificationStatus = parseEnumFilter(req.query.verificationStatus, PARTNER_VERIFICATION_FILTER);
    if (status === INVALID || verificationStatus === INVALID) {
      res.status(400).json({
        success: false,
        error: {
          code: status === INVALID ? 'INVALID_STATUS_FILTER' : 'INVALID_VERIFICATION_FILTER',
          message: status === INVALID ? 'Trạng thái lọc không hợp lệ. Hãy chọn lại bộ lọc.' : 'Trạng thái xác minh lọc không hợp lệ. Hãy chọn lại bộ lọc.',
        },
      });
      return;
    }
    const assignedAdminId = typeof req.query.assignedAdminId === 'string' ? req.query.assignedAdminId : undefined;
    const partners = await partnerService.listPartners({ status, verificationStatus, assignedAdminId });
    res.json({ success: true, data: partners });
  },

  /**
   * Màn hình 360°: một lần gọi trả đủ hồ sơ, tài khoản, thư mời, chi nhánh, thương hiệu.
   * Cố ý gộp — quản trị viên đang nghe điện thoại của chủ gym cần thấy đủ ngay, không phải
   * mở 5 tab rồi chờ 5 vòng mạng.
   */
  async detail(req: Request, res: Response) {
    try {
      const partner = await partnerService.getPartner(req.params.id);
      const owner = partner.accounts.find((a) => a.role === 'OWNER' && a.status === 'ACTIVE');

      const [gyms, brand, invitations] = await Promise.all([
        owner ? gymRepository.findByOwner(owner.userId) : Promise.resolve([]),
        partner.brandId ? brandRepository.findById(partner.brandId) : Promise.resolve(null),
        partnerInvitationService.listForPartner(partner.id),
      ]);

      // Email/tên của từng tài khoản nằm ở auth-service — gộp vào đây để tab "Tài khoản"
      // hiển thị được người thật chứ không phải một dãy uuid.
      const identities = await Promise.all(
        partner.accounts.map(async (a) => {
          try {
            return { accountId: a.id, ...(await authClient.getUser(a.userId)) };
          } catch {
            return { accountId: a.id, id: a.userId, email: null, firstName: null, lastName: null, isActive: null };
          }
        }),
      );

      res.json({ success: true, data: { partner, gyms, brand, invitations, identities } });
    } catch (e: any) {
      fail(res, e);
    }
  },

  async update(req: Request, res: Response) {
    try {
      const adminId = req.user!.userId;
      const partner = await partnerService.updatePartner(req.params.id, req.body);
      await partnerAuditService.record({
        partnerId: partner.id,
        actorUserId: adminId,
        action: 'PARTNER_UPDATED',
        req,
        metadata: { fields: Object.keys(req.body ?? {}) },
      });
      res.json({ success: true, data: partner });
    } catch (e: any) {
      fail(res, e);
    }
  },

  async resendInvitation(req: Request, res: Response) {
    try {
      const adminId = req.user!.userId;
      const { invitation, rawToken } = await partnerInvitationService.resendInvitation(req.params.invitationId, adminId);
      const link = `${appBaseUrl(req)}/partner/invite/${rawToken}`;
      const emailed = await authClient.sendEmail({
        to: invitation.email,
        subject: 'Lời mời đối tác phòng tập (gửi lại)',
        text: `Liên kết thiết lập tài khoản của bạn:\n\n${link}\n\nHiệu lực đến ${invitation.expiresAt.toLocaleString('vi-VN')}.`,
      });

      await partnerAuditService.record({
        partnerId: invitation.partnerId,
        actorUserId: adminId,
        action: 'INVITATION_RESENT',
        req,
        metadata: { email: invitation.email, sentCount: invitation.sentCount, emailSent: emailed },
      });
      res.json({ success: true, data: { invitation, inviteLink: link, emailSent: emailed } });
    } catch (e: any) {
      fail(res, e);
    }
  },

  async revokeInvitation(req: Request, res: Response) {
    try {
      const adminId = req.user!.userId;
      const invitation = await partnerInvitationService.revokeInvitation(req.params.invitationId, adminId);
      await partnerAuditService.record({
        partnerId: invitation.partnerId,
        actorUserId: adminId,
        action: 'INVITATION_REVOKED',
        req,
        metadata: { email: invitation.email },
      });
      res.json({ success: true, data: invitation });
    } catch (e: any) {
      fail(res, e);
    }
  },

  /**
   * B41 — GET /admin/partner-accounts/roles?userIds=a,b,c (chỉ admin, tối đa 200 id). Danh sách user của admin gắn nhãn
   * mọi tài khoản GYM_OWNER là "Chủ phòng gym", nhưng quản lý / lễ tân / kế toán do chủ gym mời cũng là GYM_OWNER ở
   * auth-service. Route này cho danh sách biết mỗi user thật sự là gì.
   * Trả về: { success, data: [{ userId, partnerRole: OWNER|MANAGER|RECEPTIONIST|ACCOUNTANT|null, accountStatus,
   * partnerId, partnerName }] } — mỗi id được hỏi một mục; partnerRole null = tài khoản GYM_OWNER không có tài khoản
   * partner (chủ gym cũ).
   */
  async rolesByUserIds(req: Request, res: Response) {
    const raw = typeof req.query.userIds === 'string' ? req.query.userIds : '';
    const ids = [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
    if (ids.length === 0 || ids.length > 200) {
      res.status(400).json({
        success: false,
        error: { code: 'INVALID_USER_IDS', message: 'Cần từ 1 đến 200 mã người dùng, cách nhau bằng dấu phẩy' },
      });
      return;
    }
    const rows = await partnerRepository.findAccountsByUserIds(ids);
    const byUser = new Map(rows.map((r) => [r.userId, r]));
    res.json({
      success: true,
      data: ids.map((userId) => {
        const a = byUser.get(userId);
        return {
          userId,
          partnerRole: a?.role ?? null,
          accountStatus: a?.status ?? null,
          partnerId: a?.partnerId ?? null,
          partnerName: a?.partner.legalName ?? null,
        };
      }),
    });
  },

  /**
   * GET /admin/partner-accounts/role-index (chỉ admin). Danh sách user admin lọc theo vai trò partner từng phải hỏi vai
   * trò của mọi tài khoản GYM_OWNER, 200 id mỗi lần (5+ lời gọi tuần tự, ~3.6 giây). Vai trò nhân viên chỉ ít, nên một
   * lời gọi liệt kê hết:
   * { success, data: { MANAGER: [userId], RECEPTIONIST: [userId], ACCOUNTANT: [userId] } }. Tài khoản GYM_OWNER không
   * nằm trong danh sách nào là OWNER (tài khoản OWNER thật, hoặc chủ gym cũ không có tài khoản partner — đều là "OWNER"
   * trong danh sách).
   */
  async roleIndex(_req: Request, res: Response) {
    const rows = await partnerRepository.listNonOwnerAccountRoles();
    const index: Record<string, string[]> = { MANAGER: [], RECEPTIONIST: [], ACCOUNTANT: [] };
    for (const r of rows) (index[r.role] ??= []).push(r.userId);
    res.json({ success: true, data: index });
  },

  // ── Hành động lên từng tài khoản ──────────────────────────────────────────
  async resetPassword(req: Request, res: Response) {
    try {
      const adminId = req.user!.userId;
      const account = await partnerRepository.findAccountById(req.params.accountId);
      if (!account) throw Object.assign(new Error('Không tìm thấy tài khoản'), { status: 404 });

      const { rawToken, expiresAt, user } = await authClient.issuePasswordReset(account.userId, adminId);
      const link = `${appBaseUrl(req)}/dat-lai-mat-khau/${rawToken}`;
      const emailed = await authClient.sendEmail({
        to: user.email,
        subject: 'Đặt lại mật khẩu tài khoản đối tác',
        text: `Mở liên kết sau để đặt mật khẩu mới:\n\n${link}\n\nHiệu lực đến ${new Date(expiresAt).toLocaleString('vi-VN')}.\nNếu bạn không yêu cầu, hãy bỏ qua email này.`,
      });

      await partnerAuditService.record({
        partnerId: account.partnerId,
        actorUserId: adminId,
        action: 'PASSWORD_RESET_SENT',
        targetAccountId: account.id,
        req,
        metadata: { email: user.email, emailSent: emailed },
      });
      res.json({ success: true, data: { resetLink: link, expiresAt, emailSent: emailed } });
    } catch (e: any) {
      fail(res, e);
    }
  },

  async forceLogout(req: Request, res: Response) {
    try {
      const adminId = req.user!.userId;
      const account = await partnerRepository.findAccountById(req.params.accountId);
      if (!account) throw Object.assign(new Error('Không tìm thấy tài khoản'), { status: 404 });

      const result = await authClient.revokeSessions(account.userId);
      await partnerAuditService.record({
        partnerId: account.partnerId,
        actorUserId: adminId,
        action: 'SESSIONS_REVOKED',
        targetAccountId: account.id,
        req,
        metadata: { revoked: result.revoked },
      });
      res.json({ success: true, data: result });
    } catch (e: any) {
      fail(res, e);
    }
  },

  async revokeAccount(req: Request, res: Response) {
    try {
      const adminId = req.user!.userId;
      const reason = req.body?.reason;
      const account = await partnerService.revokeAccount(req.params.accountId, adminId, reason);

      // Thu hồi quyền mà để phiên đang mở sống tiếp thì việc thu hồi chỉ có tác dụng ở lần
      // đăng nhập sau — không phải ý nghĩa của "thu hồi".
      await authClient.revokeSessions(account.userId).catch(() => null);

      await partnerAuditService.record({
        partnerId: account.partnerId,
        actorUserId: adminId,
        action: 'ACCOUNT_REVOKED',
        targetAccountId: account.id,
        reason,
        req,
      });
      res.json({ success: true, data: account });
    } catch (e: any) {
      fail(res, e);
    }
  },

  async transferOwnership(req: Request, res: Response) {
    try {
      const adminId = req.user!.userId;
      const { toAccountId, reason } = req.body ?? {};
      if (!toAccountId) throw Object.assign(new Error('toAccountId là bắt buộc'), { status: 400 });

      const result = await partnerService.transferOwnership(req.params.id, toAccountId, adminId);
      await partnerAuditService.record({
        partnerId: req.params.id,
        actorUserId: adminId,
        action: 'OWNERSHIP_TRANSFERRED',
        targetAccountId: toAccountId,
        reason,
        req,
        metadata: {
          previousOwnerAccountId: result.previousOwnerAccountId,
          gymsMoved: result.gymsMoved,
          brandsMoved: result.brandsMoved,
        },
      });
      res.json({ success: true, data: result });
    } catch (e: any) {
      fail(res, e);
    }
  },

  // ── Xem dưới góc nhìn đối tác ─────────────────────────────────────────────
  /**
   * ⚠️ KHÔNG phát hành token mạo danh. Đây là ảnh chụp CHỈ ĐỌC dữ liệu của đối tác, kết
   * xuất bằng chính quyền quản trị viên — không có credential nào của đối tác được tạo ra,
   * nên không có gì để rò rỉ hay dùng lại. Vẫn ghi nhật ký bắt buộc: một quản trị viên đọc
   * dữ liệu kinh doanh của đối tác là việc phải để lại dấu vết.
   */
  async viewAsPartner(req: Request, res: Response) {
    try {
      const adminId = req.user!.userId;
      const partner = await partnerService.getPartner(req.params.id);
      const owner = partner.accounts.find((a) => a.role === 'OWNER' && a.status === 'ACTIVE');
      if (!owner) throw Object.assign(new Error('Đối tác chưa có chủ sở hữu đang hoạt động'), { status: 409 });

      const [gyms, brand] = await Promise.all([
        gymRepository.findByOwner(owner.userId),
        partner.brandId ? brandRepository.findById(partner.brandId) : Promise.resolve(null),
      ]);

      await partnerAuditService.record({
        partnerId: partner.id,
        actorUserId: adminId,
        action: 'VIEWED_AS_PARTNER',
        req,
        metadata: { readOnly: true, gymCount: gyms.length },
      });
      logger.info(`[Partner] admin ${adminId} viewed partner ${partner.id} in read-only mode`);

      res.json({ success: true, data: { readOnly: true, partner, brand, gyms } });
    } catch (e: any) {
      fail(res, e);
    }
  },

  async auditLog(req: Request, res: Response) {
    const logs = await partnerAuditService.listForPartner(req.params.id);
    res.json({ success: true, data: logs });
  },

  // ── Phase 5 — tạm khoá / bỏ tạm khoá / chấm dứt ───────────────────────────
  async suspend(req: Request, res: Response) {
    try {
      const adminId = req.user!.userId;
      const reason = req.body?.reason;
      const partner = await partnerService.suspend(req.params.id, adminId, reason);
      await partnerAuditService.record({ partnerId: partner.id, actorUserId: adminId, action: 'PARTNER_SUSPENDED', reason, req });
      res.json({ success: true, data: partner });
    } catch (e: any) {
      fail(res, e);
    }
  },

  async unsuspend(req: Request, res: Response) {
    try {
      const adminId = req.user!.userId;
      const partner = await partnerService.unsuspend(req.params.id, adminId);
      await partnerAuditService.record({ partnerId: partner.id, actorUserId: adminId, action: 'PARTNER_UNSUSPENDED', req });
      res.json({ success: true, data: partner });
    } catch (e: any) {
      fail(res, e);
    }
  },

  async terminationImpact(req: Request, res: Response) {
    try {
      const impact = await partnerService.terminationImpact(req.params.id);
      res.json({ success: true, data: impact });
    } catch (e: any) {
      fail(res, e);
    }
  },

  async terminate(req: Request, res: Response) {
    try {
      const adminId = req.user!.userId;
      const { reason, memberPolicy } = req.body ?? {};
      const result = await partnerService.terminate(req.params.id, adminId, reason, memberPolicy);
      await partnerAuditService.record({
        partnerId: req.params.id,
        actorUserId: adminId,
        action: 'PARTNER_TERMINATED',
        reason,
        req,
        metadata: { memberPolicy, refunded: result.refunded, refundErrors: result.refundErrors },
      });
      res.json({ success: true, data: result });
    } catch (e: any) {
      fail(res, e);
    }
  },
};
