import { Request, Response } from 'express';
import { logger } from '@gym-coach/shared';
import { gymService, parseLegacyListPage } from '../services/gym.service';
import { principalId } from '../middleware/partner-context.middleware';
import {
  clientHeaderOf,
  LISTING_REVIEW_REQUIRED,
  recordClientCompatEvent,
  sendListingReviewRequired,
} from '../services/client-compat.service';
import {
  gymSearchService,
  GymSearchValidationError,
  isStatementTimeoutError,
} from '../services/gym-search.service';
import { GymCursorError } from '../services/gym-search-cursor';
import { ListingError, MIN_ADMIN_REASON_LENGTH } from '../services/gym-listing.schemas';
import { sendListingError } from './gym-listing.controller';
import { listingCompatOf } from '../services/legacy-compat.service';
import { filterByScope } from '../services/partner-permissions';
import { branchInfoFor } from '../services/staff-views';
import { withAdminSuspension } from '../services/gym-suspension-info';
import { prisma } from '../repositories/prisma';
import { amenityDto, proposalDto } from '../services/gym-amenity-catalog.service';

export const gymController = {
  async listPublic(req: Request, res: Response) {
    await recordClientCompatEvent({
      route: 'GET /gyms',
      actorUserId: req.user?.userId ?? null,
      clientHeader: clientHeaderOf(req),
      outcome: 'LEGACY_GET_GYMS_READ',
    });
    const gyms = await gymService.listApproved(parseLegacyListPage(req.query));
    res.json({ success: true, data: gyms });
  },

  async searchPublic(req: Request, res: Response) {
    try {
      const data = await gymSearchService.searchPublicGyms(req.body);
      res.json({ success: true, data });
    } catch (e: unknown) {
      if (e instanceof GymSearchValidationError || e instanceof GymCursorError) {
        res.status(e.status).json({
          success: false,
          error: { code: e.code, message: e.message },
        });
        return;
      }
      const errObj = e as { status?: number; code?: string; name?: string } | null;
      if (errObj?.code === 'CURSOR_SECRET_UNAVAILABLE') {
        logger.error({ code: errObj.code }, 'Gym search cursor key missing');
        res.status(503).json({
          success: false,
          error: { code: 'CURSOR_SECRET_UNAVAILABLE', message: 'Tìm kiếm tạm thời chưa khả dụng' },
        });
        return;
      }
      if (isStatementTimeoutError(e)) {
        // Không bao giờ log nguyên lỗi / tham số SQL (có thể mang tọa độ của người xem).
        logger.warn({ code: 'QUERY_TIMEOUT', path: '/gyms/search' }, 'Gym search timed out');
        res.status(503).json({
          success: false,
          error: { code: 'QUERY_TIMEOUT', message: 'Truy vấn tìm kiếm quá thời gian cho phép' },
        });
        return;
      }
      logger.error(
        { code: errObj?.code ?? null, name: e instanceof Error ? e.name : 'Error', path: '/gyms/search' },
        'Search gyms error',
      );
      res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Hệ thống đang gặp lỗi. Vui lòng thử lại sau.' },
      });
    }
  },

  async listBrandOptions(req: Request, res: Response) {
    try {
      const data = await gymSearchService.listBrandOptions({
        q: req.query.q,
        cursor: req.query.cursor,
        limit: req.query.limit,
      });
      res.json({ success: true, data });
    } catch (e: unknown) {
      if (e instanceof GymSearchValidationError || e instanceof GymCursorError) {
        res.status(e.status).json({
          success: false,
          error: { code: e.code, message: e.message },
        });
        return;
      }
      const errObj = e as { code?: string } | null;
      if (errObj?.code === 'CURSOR_SECRET_UNAVAILABLE') {
        logger.error({ code: errObj.code }, 'Brand options cursor key missing');
        res.status(503).json({
          success: false,
          error: { code: 'CURSOR_SECRET_UNAVAILABLE', message: 'Tìm kiếm tạm thời chưa khả dụng' },
        });
        return;
      }
      if (isStatementTimeoutError(e)) {
        logger.warn({ code: 'QUERY_TIMEOUT', path: '/gyms/brand-options' }, 'Brand options query timed out');
        res.status(503).json({
          success: false,
          error: { code: 'QUERY_TIMEOUT', message: 'Truy vấn quá thời gian cho phép' },
        });
        return;
      }
      logger.error(
        { code: errObj?.code ?? null, name: e instanceof Error ? e.name : 'Error', path: '/gyms/brand-options' },
        'List brand options error',
      );
      res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Hệ thống đang gặp lỗi. Vui lòng thử lại sau.' },
      });
    }
  },

  async getPublicById(req: Request, res: Response) {
    try {
      const gym = await gymService.getApprovedById(req.params.id);
      res.json({ success: true, data: gym });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { code: 'NOT_FOUND', message: e.message } });
    }
  },

  async createOwned(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      const gym = await gymService.createGym(ownerId, req.body, listingCompatOf(req));
      res.status(201).json({ success: true, data: gym });
    } catch (e: any) {
      if (e.status && e.status < 500) {
        // Lỗi 4xx là để client đọc (thông điệp tiếng Việt, mã ổn định); chỉ lỗi thật sự mới log ở mức error.
        res.status(e.status).json({ success: false, error: { ...(typeof e.code === 'string' ? { code: e.code } : {}), message: e.message }, message: e.message, ...(e.extra ?? {}) });
        return;
      }
      logger.error(e, 'createOwned gym error');
      res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },

  async listOwned(req: Request, res: Response) {
    const ownerId = principalId(req);
    const gyms = await gymService.listOwned(ownerId);
    // Mọi vai trò khác chủ sở hữu chỉ thấy chi nhánh trong phạm vi (kế toán để trống = cả thương hiệu). Lọc ở
    // đây chứ không ở truy vấn vì gymService.listOwned là đường dùng chung với chủ sở hữu (và với cả tầng nội
    // bộ) — phạm vi là chuyện của người gọi, không phải của kho dữ liệu. Lễ tân/kế toán nhận bản rút gọn.
    const ctx = req.partner;
    const visible = ctx ? filterByScope(ctx, gyms) : gyms;
    // N15C-08: chủ gym / quản lý (và chủ gym cũ không có ngữ cảnh partner) cũng được biết VÌ SAO admin tạm khóa chi
    // nhánh.
    const withReason = !ctx || ctx.role === 'OWNER' || ctx.role === 'MANAGER' ? await withAdminSuspension(visible as any[]) : visible;
    res.json({ success: true, data: ctx ? (withReason as any[]).map((g: any) => branchInfoFor(ctx.role, g)) : withReason });
  },

  async getOwnedById(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      const gym = await gymService.getOwnedGym(req.params.id, ownerId);
      const base: Record<string, unknown> = req.partner ? branchInfoFor(req.partner.role, gym) : gym;
      // N15C-08: chủ gym / quản lý thấy lý do khóa của admin (không bao giờ ở bản rút gọn của lễ tân / kế toán).
      const data: Record<string, unknown> =
        !req.partner || req.partner.role === 'OWNER' || req.partner.role === 'MANAGER' ? (await withAdminSuspension([gym as any]))[0] : base;
      // Listing Management: view chi nhánh của chủ gym mang lựa chọn tiện ích thật (gym_amenities, gồm cả tiện ích tự
      // đặt) và các đề xuất PENDING của chủ gym cho chi nhánh này — `facilities` chỉ là bản phản chiếu của HỆ THỐNG,
      // nên wizard mở lại trên thiết bị khác có thể lặng lẽ làm rơi một tiện ích tự đặt ở lần lưu kế tiếp.
      if (!req.partner || req.partner.role === 'OWNER') {
        const [links, proposals] = await Promise.all([
          prisma.gymAmenity.findMany({ where: { gymId: gym.id }, include: { amenity: true } }),
          prisma.amenityProposal.findMany({ where: { gymId: gym.id, ownerUserId: ownerId, status: 'PENDING' }, orderBy: { createdAt: 'asc' } }),
        ]);
        data.amenities = links.map((l) => amenityDto(l.amenity));
        data.amenityProposals = proposals.map(proposalDto);
      }
      res.json({ success: true, data });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },

  // GYM_BRANCH_FORM_SPEC.md, Phase 5 — hiện trước khi chủ gym xác nhận đóng vĩnh viễn.
  async closureImpact(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      const impact = await gymService.closureImpact(req.params.id, ownerId);
      res.json({ success: true, data: impact });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },

  async updateOwned(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      const gym = await gymService.updateOwnedGym(req.params.id, ownerId, req.body);
      res.json({ success: true, data: gym });
    } catch (e: any) {
      // description / facilities của chi nhánh đã rời DRAFT: 409 theo đúng dạng body của client cũ.
      if (e?.code === LISTING_REVIEW_REQUIRED) return sendListingReviewRequired(req, res);
      const code = e.status && typeof e.code === 'string' ? { code: e.code } : {};
      res.status(e.status || 500).json({ success: false, error: { ...code, message: e.message } });
    }
  },

  async setStatus(req: Request, res: Response) {
    try {
      const { status } = req.body ?? {};
      // N13E-10 (14/11/2026): "BOGUS" (hoặc giá trị thiếu / không phải chuỗi) từng lọt xuống Prisma và trả 500. Route
      // này chỉ có ba kết quả kiểm duyệt.
      if (typeof status !== 'string' || !['APPROVED', 'REJECTED', 'SUSPENDED'].includes(status)) {
        res.status(400).json({ success: false, error: { code: 'INVALID_STATUS', message: 'Trạng thái không hợp lệ — chỉ nhận APPROVED, REJECTED hoặc SUSPENDED' } });
        return;
      }
      const gym = await gymService.setStatus(req.params.id, status as 'APPROVED' | 'REJECTED' | 'SUSPENDED', req.user!.userId);
      res.json({ success: true, data: gym });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },

  // ── Owner (Vòng 4 / Phase C3) ────────────────────────────────────────
  async setOperationalStatus(req: Request, res: Response) {
    try {
      const ownerId = principalId(req);
      const { operationalStatus, reason, expectedReopenAt } = req.body;
      // principalId cho biết gym này của ai; còn NGƯỜI THAO TÁC là người đang đăng nhập. Với MANAGER hai giá trị khác
      // nhau, và service cần giá trị thứ hai — vừa để quyết định có được đóng vĩnh viễn không (chỉ OWNER), vừa để ghi
      // ai đã đóng chi nhánh.
      const actor = req.partner ? { userId: req.user!.userId, role: req.partner.role } : undefined;
      const gym = await gymService.setOperationalStatus(req.params.id, ownerId, operationalStatus, reason, expectedReopenAt, actor);
      res.json({ success: true, data: gym });
    } catch (e: any) {
      // `code` chỉ khi là lỗi do service chủ động ném (có status) — vd OWNER_ROLE_REQUIRED, để client phân biệt "không
      // đúng vai trò" với mọi lỗi 403 khác.
      const code = e.status && typeof e.code === 'string' ? { code: e.code } : {};
      res.status(e.status || 500).json({ success: false, error: { ...code, message: e.message } });
    }
  },

  // ── Admin (Vòng 4 / Phase C2/C3) ─────────────────────────────────────
  async listAllForAdmin(req: Request, res: Response) {
    const VALID = ['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED'];
    const raw = req.query.status;
    const status = typeof raw === 'string' && VALID.includes(raw) ? (raw as any) : undefined;
    const gyms = await gymService.listAllForAdmin(status);
    res.json({ success: true, data: gyms });
  },

  async listPermanentlyClosed(_req: Request, res: Response) {
    const gyms = await gymService.listPermanentlyClosedNeedingReview();
    res.json({ success: true, data: gyms });
  },

  async approveRename(req: Request, res: Response) {
    try {
      const gym = await gymService.approveRename(req.params.id, req.user!.userId);
      res.json({ success: true, data: gym });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },

  /** GYM_MANAGEMENT master spec §60/§62 — "Yêu cầu chỉnh sửa" theo từng trường. */
  async requestChanges(req: Request, res: Response) {
    try {
      const adminId = req.user!.userId;
      const { nameNote, addressNote } = req.body ?? {};
      const gym = await gymService.requestChanges(req.params.id, adminId, { nameNote, addressNote });
      res.json({ success: true, data: gym });
    } catch (e: any) {
      res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },

  async updateAsAdmin(req: Request, res: Response) {
    try {
      const { reason, expectedListingVersion, ...fields } = req.body ?? {};
      // `description` là một phần của tin đăng công khai: admin sửa nó là một bản sửa ADMIN_DIRECT (lý do tối thiểu
      // MIN_ADMIN_REASON_LENGTH ký tự, lưu trên bản sửa; expectedListingVersion tùy chọn — nếu có thì phải khớp). Các
      // trường còn lại (name / address / city / phone / email) là thông tin vận hành và chỉ ghi một dòng audit.
      const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
      if (fields.description !== undefined && trimmedReason.length < MIN_ADMIN_REASON_LENGTH) {
        return res.status(400).json({
          success: false,
          error: { code: 'REASON_REQUIRED', message: `Cần nhập lý do (tối thiểu ${MIN_ADMIN_REASON_LENGTH} ký tự) khi sửa phần giới thiệu của chi nhánh` },
        });
      }
      const gym = await gymService.updateGymAsAdmin(req.params.id, fields, {
        adminId: req.user!.userId,
        reason: trimmedReason || undefined,
        expectedListingVersion: typeof expectedListingVersion === 'number' ? expectedListingVersion : undefined,
      });
      return res.json({ success: true, data: gym });
    } catch (e: any) {
      // Quy trình tin đăng trả về các mã máy của nó (LISTING_STALE, GYM_IS_DRAFT, NO_CHANGES, ...).
      if (e instanceof ListingError) return sendListingError(res, e);
      return res.status(e.status || 500).json({ success: false, error: { message: e.message } });
    }
  },
};
