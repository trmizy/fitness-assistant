import { randomUUID } from 'node:crypto';
import { logger } from '@gym-coach/shared';
import { gymRepository } from '../repositories/gym.repository';
import { reviewRepository } from '../repositories/review.repository';
import { membershipRepository } from '../repositories/membership.repository';
import { planRepository } from '../repositories/plan.repository';
import { brandService } from './brand.service';
import { brandRepository } from '../repositories/brand.repository';
import { prisma } from '../repositories/prisma';
import { withCompatWriter } from '../repositories/compat-writer';
import { replaceDraftSystemAmenitiesTx } from './gym-amenity.service';
import { applyAmenitySelectionTx, type AmenitySelectionInput } from './gym-amenity-selection.service';
import { LEGACY_NO_HEADER, createdFlowVersionData, amenitiesRequired, amenitiesRequiredError, recordLegacyCompatTx, recordLegacyRejectedEvent, type ListingCompat } from './legacy-compat.service';
import { listingReviewRequiredError } from './client-compat.service';
import type { GymOperationalStatus, PartnerAccountRole } from '../generated/prisma';
import { brandLogoUrl } from './gym-photo-url';
import { gymPublicRepository, toPublicGymDto, toPublicGymPhotos, toPublicOperatingHours, toPublicBrandBranchDto } from './gym-public';
import { gymHoursRepository } from '../repositories/gym-hours.repository';
import { directEditTx } from './gym-listing-apply.service';
import { recordPartnerAudit, resolvePartnerId } from './gym-listing.helpers';
import { partnerAuditService } from './partner-audit.service';
import { sendListingNotices } from './gym-listing-notify';
import { closureRefundScope } from './gym-closure-refund.service';

function err(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

/** Tài khoản thực sự đang đổi trạng thái vận hành — xem setOperationalStatus. */
export interface OperationalStatusActor {
  /** Người đang đăng nhập (req.user.userId). Với MANAGER đây KHÔNG phải chủ sở hữu (principal). */
  userId: string;
  role: PartnerAccountRole;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Dòng audit cho hành động admin trên một chi nhánh, ghi ngay sau thay đổi (partnerAuditService.record không bao giờ ném lỗi). */
async function auditGymAdminAction(
  gym: { id: string; ownerId: string; brandId: string | null },
  actorUserId: string | undefined,
  action: 'GYM_ADMIN_STATUS_CHANGED' | 'GYM_ADMIN_RENAME_APPROVED',
  metadata: Record<string, unknown>,
) {
  if (!actorUserId) return;
  const partnerId = await resolvePartnerId(prisma, gym);
  if (!partnerId) {
    logger.warn({ gymId: gym.id, action }, '[Gym] owner has no partner record - PartnerAuditLog row skipped');
    return;
  }
  await partnerAuditService.record({ partnerId, actorUserId, action, metadata: { gymId: gym.id, ...metadata } });
}

/** GYM_ADMIN_UPDATED: ai đã đổi cột vận hành / định danh nào của chi nhánh, từ gì sang gì, và vì sao. */
async function auditAdminUpdate(
  tx: Parameters<typeof recordPartnerAudit>[0],
  before: { id: string; ownerId: string; brandId: string | null } & Record<string, any>,
  patch: Record<string, unknown>,
  ctx: { adminId?: string; reason?: string },
) {
  if (!ctx.adminId) return;
  const changed: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of ['name', 'address', 'city', 'phone', 'email', 'description'] as const) {
    if (key in patch) changed[key] = { from: before[key] ?? null, to: patch[key] ?? null };
  }
  if (Object.keys(changed).length === 0) return;
  await recordPartnerAudit(tx, before, {
    actorUserId: ctx.adminId,
    action: 'GYM_ADMIN_UPDATED',
    reason: ctx.reason ?? null,
    metadata: { changed },
  });
}

/** Kích thước trang của `GET /gyms` cũ: response Lambda bị chặn ở 6 MB, và danh sách ~2.4k chi nhánh không phân trang từng làm vượt (HTTP 413 -> 500). */
export const LEGACY_LIST_DEFAULT_LIMIT = 50;
export const LEGACY_LIST_MAX_LIMIT = 100;

/**
 * `?limit=&offset=` của danh sách cũ. App bản cũ không gửi cả hai, và một route đọc công khai không bao giờ được trả
 * 4xx cho họ, nên đầu vào xấu bị ép về giá trị hợp lệ chứ không bị từ chối: limit thiếu / không phải số nguyên / < 1 ->
 * 50, limit > 100 -> 100, offset thiếu / không phải số nguyên / âm -> 0.
 */
export function parseLegacyListPage(query: { limit?: unknown; offset?: unknown }): { limit: number; offset: number } {
  const int = (v: unknown): number | null => {
    const raw = Array.isArray(v) ? v[0] : v;
    if (typeof raw !== 'string' || !/^-?\d{1,9}$/.test(raw.trim())) return null;
    return Number(raw.trim());
  };
  const l = int(query.limit);
  const o = int(query.offset);
  return {
    limit: l === null || l < 1 ? LEGACY_LIST_DEFAULT_LIMIT : Math.min(l, LEGACY_LIST_MAX_LIMIT),
    offset: o === null || o < 0 ? 0 : o,
  };
}

export const gymService = {
  async listApproved(page: { limit: number; offset: number } = { limit: LEGACY_LIST_DEFAULT_LIMIT, offset: 0 }) {
    // Listing Management B1 — one visibility rule (gymPublicWhere: APPROVED + OPEN + owner not hidden). Phase 5 mục
    // 5.1:
    // tạm khoá/chấm dứt đối tác thì ẩn khỏi trang tìm kiếm công khai, dù `status`/`operationalStatus` riêng của từng
    // chi nhánh không đổi (khách cũ vẫn check-in bình thường — chỉ khách MỚI không tìm thấy để đăng ký).
    // Phân trang ở DB (take/skip) → rating + giá thấp nhất chỉ tính cho đúng trang trả về.
    const gyms = await gymPublicRepository.findPublishedList(page);
    const brandIds = [...new Set(gyms.map((g) => g.brandId).filter((id): id is string => !!id))];
    const [ratings, cheapestByBrand] = await Promise.all([
      reviewRepository.aggregateForGyms(gyms.map((g) => g.id)),
      planRepository.findCheapestActiveByBrands(brandIds),
    ]);
    // "fromPrice" — lọc "theo mức giá" ở trang tìm kiếm cần giá thấp nhất của MỖI THƯƠNG
    // HIỆU (gói là brand-wide, một chi nhánh không có giá riêng — xem GymMembershipPlan's
    // doc comment). null nghĩa là brand này chưa có gói nào đang mở bán — ẩn khỏi mọi mức
    // giá cụ thể ở bộ lọc, không mặc định rơi vào bất kỳ khoảng nào.
    return gyms.map((g) => {
      const r = ratings.get(g.id);
      return {
        ...toPublicGymDto(g),
        averageRating: round2(r?.averageRating ?? 0),
        reviewCount: r?.count ?? 0,
        fromPrice: g.brandId ? (cheapestByBrand.get(g.brandId) ?? null) : null,
      };
    });
  },

  /**
   * Chỉ brandId, cho những chỗ chỉ cần biết "brand nào bán gói tại gym này" (danh sách công khai của
   * plan.controller.ts) mà không phải trả giá cho phần tổng hợp đánh giá của getApprovedById. Trả null cho gym không có
   * brand (gym đơn lẻ cũ) hoặc không tồn tại — caller xử lý hai trường hợp như nhau: không có gì để liệt kê.
   */
  async getBrandIdForGym(gymId: string): Promise<string | null> {
    const gym = await gymRepository.findById(gymId);
    return gym?.brandId ?? null;
  },

  async getApprovedById(id: string) {
    const gym = await gymPublicRepository.findPublishedById(id);
    if (!gym) throw err('Gym not found', 404);
    const [r, siblings, logoUrl] = await Promise.all([
      reviewRepository.aggregateForGym(id),
      gym.brandId ? gymPublicRepository.findPublishedBranchesOfBrand(gym.brandId) : Promise.resolve([]),
      brandLogoUrl(gym.brand?.logoKey),
    ]);
    // MỘT truy vấn giờ mở cửa cho chi nhánh đang xem + mọi chi nhánh cùng thương hiệu (không N+1).
    const hoursByGym = await gymHoursRepository.findByGyms([...new Set([id, ...siblings.map((b) => b.id)])]);
    return {
      ...toPublicGymDto(gym, { brandLogoUrl: logoUrl }),
      // B43: chi nhánh đóng tạm thời vẫn được trả ở đây; client hiện "tạm đóng cửa" (+ closureReason và
      // expectedReopenAt khi chủ gym có đặt) và không được cho mua / check-in. `isOpen` là cờ duy nhất cần đọc.
      isOpen: gym.operationalStatus === 'OPEN',
      isTemporarilyClosed: gym.operationalStatus === 'TEMPORARILY_CLOSED',
      averageRating: round2(r.averageRating),
      reviewCount: r.count,
      // Chỉ ảnh PUBLISHED (kiểu PublishedGymSource bảo đảm), URL cố định /media/gym-photos/:id — bucket vẫn riêng tư,
      // mỗi lần tải lại sẽ được chuyển hướng sang link ký tạm mới.
      photos: toPublicGymPhotos(gym),
      // Giờ mở cửa chủ gym nhập ở wizard (Q8/N14G-03). [] = chưa có dữ liệu → client ẩn mục này.
      operatingHours: toPublicOperatingHours(hoursByGym.get(id) ?? []),
      // Mọi chi nhánh đang mở của cùng thương hiệu (kể cả chi nhánh này) — cho bản đồ chi nhánh.
      // Mỗi chi nhánh kèm trạng thái mở cửa + giờ mở cửa riêng (cùng quy tắc / hình dạng với các trường cấp cao nhất).
      brandBranches: siblings.map((b) => toPublicBrandBranchDto(b, hoursByGym.get(b.id) ?? [])),
    };
  },

  /**
   * Một chủ sở hữu, một brand: mọi gym chủ tạo ra là chi nhánh của brand CỦA HỌ. Gym gia nhập brand nào hoàn toàn do
   * server quyết định từ quyền sở hữu, không bao giờ do client truyền (`brandId` trong body vẫn được nhận cho tương
   * thích ngược nhưng bị bỏ qua) — đóng hẳn mối lo "đoán brandId của người khác", không chỉ chặn nó.
   *
   * Brand KHÔNG được tự tạo ở đây từ tên của gym đầu tiên — cách đó từng tạo brand mang tên bất kỳ thứ gì chủ gym gõ
   * cho chi nhánh đầu, không ai hỏi. MyGymsPage nay nhắc chủ gym mới đặt tên brand trước khi tới được lời gọi này, nên
   * khi createGym chạy thì brand được mong đợi đã tồn tại; nếu không có thì ném lỗi chứ không tự ứng biến một cái.
   */
  async createGym(
    ownerId: string,
    data: {
      name: string; description?: string; address: string; city?: string; phone?: string; email?: string;
      provinceCode?: number | null; wardCode?: number | null; latitude?: number | null; longitude?: number | null;
    } & AmenitySelectionInput,
    compat: ListingCompat = LEGACY_NO_HEADER,
  ) {
    const existingBrands = await brandService.listOwned(ownerId);
    const brand = existingBrands[0];
    if (!brand) {
      throw err('Hãy đặt tên thương hiệu của bạn trước khi tạo phòng gym', 400);
    }
    // Listing Management B3 (plan 3, 12.8) — tạo nhanh. Chi nhánh ở PENDING_REVIEW và tiện ích của nó (dòng catalogue +
    // đề xuất riêng) được lưu cùng trong MỘT transaction, như wizard. Client mới: >= 1 tiện ích nếu không 422
    // AMENITIES_REQUIRED. Client cũ (không header): được nhận mà không có tiện ích nào khi LISTING_LEGACY_CLIENT_COMPAT
    // bật (chi nhánh được gắn nhãn legacy_no_amenities, sự kiện ACCEPTED + legacy_client_at ghi trong transaction này);
    // bị từ chối 422 + sự kiện REJECTED_422 khi cờ tắt.
    const gymId = randomUUID();
    try {
      return await prisma.$transaction(async (tx) => {
        await withCompatWriter(tx);
        const created = await tx.gym.create({
          data: {
            id: gymId,
            ownerId,
            name: data.name,
            pendingName: data.name,
            description: data.description,
            address: data.address,
            pendingAddress: data.address,
            city: data.city,
            phone: data.phone,
            email: data.email,
            provinceCode: data.provinceCode ?? undefined,
            wardCode: data.wardCode ?? undefined,
            latitude: data.latitude ?? undefined,
            longitude: data.longitude ?? undefined,
            ...createdFlowVersionData(compat),
            brand: { connect: { id: brand.id } },
          },
        });
        const counts = await applyAmenitySelectionTx(tx, created, ownerId, {
          amenityIds: data.amenityIds,
          proposals: data.proposals,
          proposalIds: data.proposalIds,
        });
        const total = counts.amenityCount + counts.pendingProposalCount;
        if (total === 0 && amenitiesRequired(compat, created.createdFlowVersion)) throw amenitiesRequiredError(compat);
        await recordLegacyCompatTx(tx, {
          action: 'BRANCH_CREATE_QUICK',
          entityType: 'GYM',
          entityId: created.id,
          actorUserId: ownerId,
          flowHeader: compat.flowHeader,
          clientHeader: compat.clientHeader,
          outcome: 'ACCEPTED',
          legacyNoAmenities: total === 0,
        });
        return tx.gym.findUniqueOrThrow({ where: { id: created.id } });
      });
    } catch (e) {
      if ((e as { code?: string })?.code === 'AMENITIES_REQUIRED' && !compat.newClient) {
        // Chi nhánh chưa từng được tạo (đã rollback), nên sự kiện trỏ về hồ sơ partner của người nộp nếu có.
        const partnerId = await resolvePartnerId(prisma, { ownerId, brandId: brand.id });
        await recordLegacyRejectedEvent({
          action: 'BRANCH_CREATE_QUICK',
          entityType: partnerId ? 'GYM_PARTNER' : 'GYM',
          entityId: partnerId ?? gymId,
          actorUserId: ownerId,
          flowHeader: compat.flowHeader,
          clientHeader: compat.clientHeader,
        });
      }
      throw e;
    }
  },

  async getOwnedGym(gymId: string, ownerId: string) {
    const gym = await gymRepository.findById(gymId);
    if (!gym) throw err('Gym not found', 404);
    if (gym.ownerId !== ownerId) throw err('Not authorized — you do not own this gym', 403);
    return gym;
  },

  /**
   * Gắn averageRating/reviewCount giống danh sách công khai, cộng activeMemberCount (DTO công khai không bao giờ lộ —
   * chỉ dành cho chủ gym) — nuôi các thẻ dashboard "Phòng gym của tôi". Chủ gym vẫn thấy tên/địa chỉ thô của chính họ ở
   * đây (không phải tên đã duyệt thay thế của toPublicGym); chỉ thứ HIỂN THỊ CÔNG KHAI mới bị chặn theo bản đã duyệt,
   * không phải thứ chủ thấy về gym của mình.
   */
  async listOwned(ownerId: string) {
    const gyms = await gymRepository.findByOwner(ownerId);
    const gymIds = gyms.map((g) => g.id);
    const [ratings, memberCounts] = await Promise.all([
      reviewRepository.aggregateForGyms(gymIds),
      membershipRepository.countActiveByGyms(gymIds),
    ]);
    return gyms.map((g) => {
      const r = ratings.get(g.id);
      return {
        ...g,
        averageRating: round2(r?.averageRating ?? 0),
        reviewCount: r?.count ?? 0,
        activeMemberCount: memberCounts.get(g.id) ?? 0,
      };
    });
  },

  /**
   * Vòng 4 / Phase C2 — đổi tên/địa chỉ chỉ ghi vào pendingName/pendingAddress (approvedName/approvedAddress giữ nguyên
   * tới khi admin duyệt); mọi trường khác ở đây (description/city/phone/email) vẫn sửa tự do như trước giai đoạn này.
   * GYM_BRANCH_FORM_SPEC.md §51/§79/§89 — phần xử lý `brandId` của Phase C4 cũ (chuyển gym sang brand chủ sở hữu, hoặc
   * truyền null để tách) đã bị gỡ hoàn toàn: chi nhánh thuộc vĩnh viễn brand duy nhất của chủ, không có "Đổi brand" và
   * không có chi nhánh đơn lẻ. Đã xác nhận với người dùng trước khi gỡ khả năng này, không chỉ trường schema chặn nó ở
   * tầng HTTP.
   */
  async updateOwnedGym(
    gymId: string,
    ownerId: string,
    data: Partial<{
      name: string; description: string; address: string; city: string; phone: string; email: string;
      provinceCode: number | null; wardCode: number | null; latitude: number | null; longitude: number | null;
      locationNote: string; facilities: string[];
    }>,
  ) {
    const gym = await this.getOwnedGym(gymId, ownerId);
    const patch: Record<string, unknown> = {};

    // Listing Management B3/B4 — description và facilities là một phần của TIN ĐĂNG CÔNG KHAI: khi chi nhánh đã rời
    // DRAFT chúng chỉ đổi qua bản sửa được duyệt, không bao giờ ghi trực tiếp. Cả request bị từ chối (409
    // LISTING_REVIEW_REQUIRED) trước khi ghi gì. Chi nhánh DRAFT (wizard) không bị ảnh hưởng.
    if (gym.status !== 'DRAFT' && (data.description !== undefined || data.facilities !== undefined)) {
      throw listingReviewRequiredError();
    }

    if (data.locationNote !== undefined) patch.locationNote = data.locationNote;
    if (data.name !== undefined) {
      patch.name = data.name;
      if (data.name !== gym.name) patch.pendingName = data.name;
      // GYM_MANAGEMENT master spec §60/§62 — sửa đúng trường mà ghi chú "Yêu cầu chỉnh sửa" nói tới được tính là chủ
      // gym nộp lại; ghi chú đang đứng không còn mô tả giá trị hiện tại (vừa đổi), nên xóa ở đây thay vì để cũ mãi.
      patch.pendingNameNote = null;
    }
    if (data.address !== undefined) {
      patch.address = data.address;
      if (data.address !== gym.address) patch.pendingAddress = data.address;
      patch.pendingAddressNote = null;
    }
    if (data.description !== undefined) patch.description = data.description;
    if (data.city !== undefined) patch.city = data.city;
    if (data.phone !== undefined) patch.phone = data.phone;
    if (data.email !== undefined) patch.email = data.email;
    if (data.provinceCode !== undefined) patch.provinceCode = data.provinceCode;
    if (data.wardCode !== undefined) patch.wardCode = data.wardCode;
    if (data.latitude !== undefined) patch.latitude = data.latitude;
    if (data.longitude !== undefined) patch.longitude = data.longitude;

    // Khi không trường nào còn ghi chú đang đứng, mục yêu cầu chỉnh sửa đã xử lý xong hoàn toàn — xóa mốc thời gian để
    // nó rời hàng đợi "cần xem" của admin.
    const nameNoteGone = patch.pendingNameNote === null;
    const addressNoteGone = patch.pendingAddressNote === null;
    if ((nameNoteGone || gym.pendingNameNote === null) && (addressNoteGone || gym.pendingAddressNote === null)) {
      patch.changesRequestedAt = null;
      patch.changesRequestedBy = null;
    }

    // `facilities` chỉ là bản phản chiếu của gym_amenities (B4): lựa chọn của chi nhánh DRAFT ghi vào gym_amenities và
    // bản phản chiếu được đồng bộ lại; không gì ghi trực tiếp vào mảng đó.
    if (data.facilities === undefined) return gymRepository.update(gymId, patch);
    const facilities = data.facilities;
    return prisma.$transaction(async (tx) => {
      await withCompatWriter(tx);
      if (Object.keys(patch).length > 0) await tx.gym.update({ where: { id: gymId }, data: patch });
      await replaceDraftSystemAmenitiesTx(tx, gymId, facilities);
      return tx.gym.findUniqueOrThrow({ where: { id: gymId } });
    });
  },

  /**
   * GYM_MANAGEMENT master spec §60/§62 — "Yêu cầu chỉnh sửa" trên từng trường (tên và/hoặc địa chỉ — hai trường duy
   * nhất được kiểm duyệt) kèm ghi chú theo trường, thay vì duyệt/từ chối cứng. Cố ý KHÔNG đụng `status`: gym
   * PENDING_REVIEW lần đầu vẫn PENDING_REVIEW, gym đã APPROVED đang xem xét đổi tên vẫn APPROVED — không bao giờ làm
   * lùi chi nhánh đã duyệt chỉ vì một thay đổi sau cần xem lại.
   */
  async requestChanges(gymId: string, adminId: string, notes: { nameNote?: string; addressNote?: string }) {
    const gym = await gymRepository.findById(gymId);
    if (!gym) throw err('Gym not found', 404);
    if (!notes.nameNote?.trim() && !notes.addressNote?.trim()) {
      throw err('Cần ít nhất một ghi chú cho tên hoặc địa chỉ', 400);
    }
    return gymRepository.update(gymId, {
      pendingNameNote: notes.nameNote?.trim() || null,
      pendingAddressNote: notes.addressNote?.trim() || null,
      changesRequestedAt: new Date(),
      changesRequestedBy: adminId,
    });
  },

  /**
   * Vòng 4 / Phase C1/C2 — LẦN ĐẦU một gym chuyển sang APPROVED, chính hành động admin đó cũng thực hiện duyệt tên/địa
   * chỉ lần đầu của gym (approvedName/approvedAddress đến giờ vẫn null) VÀ, nếu gym thuộc một brand chưa từng có chi
   * nhánh nào được duyệt, cả việc duyệt chi nhánh đầu tiên của brand — cả hai phản chiếu đúng quy tắc của C1: "Lần
   * duyệt đầu xảy ra khi admin duyệt chi nhánh ĐẦU TIÊN của brand." Không cần hành động admin mới cho hai lần duyệt đầu
   * này; chỉ lần đổi tên SAU mới cần các hành động approveRename riêng bên dưới. Duyệt lại (vd SUSPENDED -> APPROVED
   * lần nữa) không làm gì ở đây vì approvedName lúc đó đã khác null — không được lặng lẽ cho qua một lần đổi tên chưa
   * từng đi qua approveRename.
   */
  async setStatus(gymId: string, status: 'APPROVED' | 'REJECTED' | 'SUSPENDED', actorUserId?: string) {
    const gym = await gymRepository.findById(gymId);
    if (!gym) throw err('Gym not found', 404);

    if (status === 'APPROVED' && gym.approvedName === null) {
      await gymRepository.update(gymId, {
        approvedName: gym.pendingName ?? gym.name,
        approvedAddress: gym.pendingAddress ?? gym.address,
        pendingName: null,
        pendingAddress: null,
        // Duyệt cũng giải quyết ghi chú "Yêu cầu chỉnh sửa" đang đứng, như khi chủ gym nộp lại — không còn gì chờ để
        // góp ý.
        pendingNameNote: null,
        pendingAddressNote: null,
        changesRequestedAt: null,
        changesRequestedBy: null,
      });

      if (gym.brandId) {
        const brand = await brandRepository.findById(gym.brandId);
        if (brand && brand.approvedName === null) {
          await brandRepository.update(gym.brandId, { approvedName: brand.pendingName ?? brand.name, pendingName: null });
        }
      }
    }

    const updated = await gymRepository.updateStatus(gymId, status);
    // Listing Management B2 — GYM_ADMIN_STATUS_CHANGED. Ghi ngay sau thay đổi (cố gắng hết sức:
    // partnerAuditService.record không bao giờ ném lỗi). Không có admin thao tác (caller nội bộ / test cũ) thì không
    // ghi dòng audit.
    await auditGymAdminAction(gym, actorUserId, 'GYM_ADMIN_STATUS_CHANGED', { from: gym.status, to: status });
    return updated;
  },

  /**
   * Vòng 4 / Phase C2 — hành động admin riêng "Duyệt đổi tên/địa chỉ" cho lần đổi tên SAU của gym ĐÃ được duyệt. Chuyển
   * trường nào (tên/địa chỉ) thực sự đang chờ; để nguyên trường kia nếu chỉ một trường thay đổi.
   */
  async approveRename(gymId: string, actorUserId?: string) {
    const gym = await gymRepository.findById(gymId);
    if (!gym) throw err('Gym not found', 404);
    if (gym.pendingName === null && gym.pendingAddress === null) {
      throw err('Phòng gym này không có tên/địa chỉ nào đang chờ duyệt', 409);
    }
    const updated = await gymRepository.update(gymId, {
      ...(gym.pendingName !== null ? { approvedName: gym.pendingName, pendingName: null } : {}),
      ...(gym.pendingAddress !== null ? { approvedAddress: gym.pendingAddress, pendingAddress: null } : {}),
      pendingNameNote: null,
      pendingAddressNote: null,
      changesRequestedAt: null,
      changesRequestedBy: null,
    });
    await auditGymAdminAction(gym, actorUserId, 'GYM_ADMIN_RENAME_APPROVED', {
      ...(gym.pendingName !== null ? { name: { from: gym.approvedName, to: gym.pendingName } } : {}),
      ...(gym.pendingAddress !== null ? { address: { from: gym.approvedAddress, to: gym.pendingAddress } } : {}),
    });
    return updated;
  },

  /**
   * "Quản lý gym & owner" — admin sửa trực tiếp thông tin chi nhánh, khác updateOwnedGym của chủ gym ở trên: tên/địa
   * chỉ có hiệu lực trên CẢ trường thô lẫn approvedName/approvedAddress trong cùng một lần ghi (mọi đổi tên chờ duyệt
   * do chủ gửi bị bỏ — bản sửa của admin thay thế nó, không còn ai để "duyệt" thay đổi của chính admin).
   * phone/email/description/city cũng không có cổng duyệt với chủ nên ở đây là ghi đè thẳng. Không lọc ownerId — thao
   * tác trên mọi gym bất kể chủ là ai, khác getOwnedGym/updateOwnedGym.
   */
  async updateGymAsAdmin(
    gymId: string,
    data: Partial<{ name: string; description: string; address: string; city: string; phone: string; email: string }>,
    ctx: { adminId?: string; reason?: string; expectedListingVersion?: number } = {},
  ) {
    const gym = await gymRepository.findById(gymId);
    if (!gym) throw err('Gym not found', 404);

    const patch: Record<string, unknown> = {};
    if (data.name !== undefined) {
      patch.name = data.name;
      patch.approvedName = data.name;
      patch.pendingName = null;
      patch.pendingNameNote = null;
    }
    if (data.address !== undefined) {
      patch.address = data.address;
      patch.approvedAddress = data.address;
      patch.pendingAddress = null;
      patch.pendingAddressNote = null;
    }
    if (data.city !== undefined) patch.city = data.city;
    if (data.phone !== undefined) patch.phone = data.phone;
    if (data.email !== undefined) patch.email = data.email;
    if (data.name !== undefined || data.address !== undefined) {
      patch.changesRequestedAt = null;
      patch.changesRequestedBy = null;
    }

    // Listing Management B2 — `description` là một phần của TIN ĐĂNG CÔNG KHAI: với chi nhánh đã rời DRAFT nó là một
    // bản sửa ADMIN_DIRECT (lý do >= 10 ký tự lưu kèm, tôn trọng expectedListingVersion khi có, listing_version + 1,
    // previous_snapshot, đồng bộ bản phản chiếu, audit LISTING_ADMIN_EDITED, bản sửa đang chờ thành STALE + một bản
    // nháp rebase). Chi nhánh DRAFT chưa có tin đăng — wizard sở hữu nó — nên description được ghi thẳng như trước.
    const descriptionNow = data.description !== undefined ? data.description.trim() || null : undefined;
    const descriptionChanged = descriptionNow !== undefined && descriptionNow !== ((gym.description ?? '').trim() || null);
    const viaRevision = descriptionChanged && gym.status !== 'DRAFT';
    if (descriptionChanged && !viaRevision) patch.description = descriptionNow;

    if (!viaRevision) {
      if (Object.keys(patch).length === 0) return gym;
      return prisma.$transaction(async (tx) => {
        await withCompatWriter(tx);
        const updated = await tx.gym.update({ where: { id: gymId }, data: patch });
        await auditAdminUpdate(tx, gym, patch, ctx);
        return updated;
      });
    }

    const out = await prisma.$transaction(async (tx) => {
      // Thứ tự khóa: bản sửa tin đăng (bản sửa đang mở -> gym) trước, rồi mới các cột thường.
      const direct = await directEditTx(tx, ctx.adminId ?? 'system', gymId, {
        description: descriptionNow,
        reason: ctx.reason as string,
        expectedListingVersion: ctx.expectedListingVersion ?? null,
      });
      let updated = await tx.gym.findUniqueOrThrow({ where: { id: gymId } });
      if (Object.keys(patch).length > 0) {
        await withCompatWriter(tx);
        updated = await tx.gym.update({ where: { id: gymId }, data: patch });
        await auditAdminUpdate(tx, gym, patch, ctx);
      }
      return { gym: updated, direct };
    });
    await sendListingNotices(out.direct.notices);
    return Object.assign(out.gym, { listing: { revisionId: out.direct.revisionId, listingVersion: out.direct.listingVersion } });
  },

  /**
   * Vòng 4 / Phase C3 — công tắc mở/đóng của chính chủ gym, độc lập với `status` kiểm duyệt của admin. Máy trạng thái:
   * OPEN -> TEMPORARILY_CLOSED hoặc PERMANENTLY_CLOSED (bắt buộc lý do); TEMPORARILY_CLOSED -> OPEN (mở lại) hoặc
   * PERMANENTLY_CLOSED; PERMANENTLY_CLOSED là trạng thái cuối — không gì ở đây chuyển ra khỏi nó (cần admin/can thiệp
   * thủ công thật sự, ngoài phạm vi giai đoạn này).
   *
   * Ai làm được gì: MANAGER của chi nhánh được đóng tạm thời và mở lại các chi nhánh trong phạm vi của mình
   * (requireGymScope của route); PERMANENTLY_CLOSED chỉ OWNER. Nó không đảo ngược được và chấm dứt hoạt động của chi
   * nhánh — membership còn lại chờ admin xét hoàn tiền, thỏa thuận PT không nhận được hợp đồng mới — là quyết định của
   * chủ, không phải của quản lý chi nhánh.
   *
   * `ownerId` là chủ sở hữu PRINCIPAL mà gym gắn khóa vào (request của MANAGER mang id chủ của họ ở đó), nên không trả
   * lời được "ai đang thao tác". Đó là việc của `actor`: quy tắc vai trò đọc `actor.role`, và `closedBy` ghi
   * `actor.userId`. Quy tắc được ép ở đây chứ không chỉ ở route để không caller nào tới được lệnh ghi mà thiếu nó, và
   * nó fail-closed — đóng vĩnh viễn mà không có actor thì bị từ chối.
   */
  async setOperationalStatus(
    gymId: string,
    ownerId: string,
    target: GymOperationalStatus,
    reason?: string,
    expectedReopenAt?: Date,
    actor?: OperationalStatusActor,
  ) {
    if (target === 'PERMANENTLY_CLOSED' && actor?.role !== 'OWNER') {
      throw Object.assign(
        err('Chỉ chủ sở hữu mới được đóng cửa vĩnh viễn chi nhánh — tài khoản quản lý chỉ có thể tạm đóng cửa hoặc mở lại', 403),
        { code: 'OWNER_ROLE_REQUIRED' },
      );
    }

    const gym = await this.getOwnedGym(gymId, ownerId);
    if (gym.operationalStatus === 'PERMANENTLY_CLOSED') {
      throw err('Phòng gym đã đóng cửa vĩnh viễn, không thể đổi trạng thái', 409);
    }
    if (target === gym.operationalStatus) {
      throw err(`Phòng gym đã ở trạng thái ${target}`, 409);
    }

    if (target === 'OPEN') {
      if (gym.operationalStatus !== 'TEMPORARILY_CLOSED') {
        throw err('Chỉ có thể mở lại phòng gym đang tạm đóng cửa', 409);
      }
      return gymRepository.setOperationalStatus(gymId, 'OPEN', {
        closureReason: null,
        // Xóa cùng lý do: cặp này mô tả lần đóng HIỆN TẠI, và gym đang mở thì không có lần đóng nào.
        closedBy: null,
        expectedReopenAt: null,
        reopenedAt: new Date(),
      });
    }

    // TEMPORARILY_CLOSED hoặc PERMANENTLY_CLOSED — cả hai đều cần lý do (cột `closureReason` có để hàng đợi/mục cần xử
    // lý của admin có gì để hiện).
    if (!reason?.trim()) throw err('Vui lòng cho biết lý do đóng cửa', 400);

    const updated = await gymRepository.setOperationalStatus(gymId, target, {
      closureReason: reason.trim(),
      closedAt: new Date(),
      // Dấu audit cho lần đóng này: ai (tài khoản thao tác, không phải chủ principal), cùng với khi nào (closedAt) và
      // vì sao (closureReason) trên chính dòng của chi nhánh.
      closedBy: actor?.userId ?? null,
      // Ngày mở lại chỉ có nghĩa với đóng tạm thời — đóng vĩnh viễn không có.
      expectedReopenAt: target === 'TEMPORARILY_CLOSED' ? expectedReopenAt ?? null : null,
    });

    if (target === 'PERMANENTLY_CLOSED') {
      // Membership cấp brand: chỉ cần admin xét hoàn tiền khi brand không còn chi nhánh nào hội viên dùng được.
      const scope = await closureRefundScope(gym);
      logger.warn(
        scope.brandStillOperating
          ? `[Gym] ${gymId} (${gym.name}) PERMANENTLY_CLOSED by owner ${actor?.userId} — brand still has ${scope.otherUsableBranches} usable branch(es); no GYM_CLOSED refund review needed (${scope.membersKeepingAccess} member(s) keep access)`
          : `[Gym] ${gymId} (${gym.name}) PERMANENTLY_CLOSED by owner ${actor?.userId} — ${scope.refundable.length} active membership(s) need admin review for a refund (reason: GYM_CLOSED)`,
      );
    }

    return updated;
  },

  /**
   * GYM_BRANCH_FORM_SPEC.md, Phase 5 — tóm tắt tác động của việc đóng vĩnh viễn cho chủ gym. Phản chiếu doc của
   * partnerService.terminationImpact ("không được để [actor] bấm [huỷ] mà không biết mình đang ảnh hưởng tới bao nhiêu
   * người"), thu hẹp từ cả partner (mọi gym) xuống đúng chi nhánh NÀY. Mọi lời gọi liên service đều cố-gắng-hết-sức —
   * payment-service chậm/lỗi không được chặn màn cảnh báo hiện ra.
   */
  async closureImpact(gymId: string, ownerId: string) {
    const ownedGym = await this.getOwnedGym(gymId, ownerId); // ownership check — throws if not this owner's gym

    const { membershipService } = await import('./membership.service');
    const { paymentClient } = await import('../clients/payment.client');
    const { prisma } = await import('../repositories/prisma');

    const [refundScope, activeCollaborations, wallet] = await Promise.all([
      // Hoàn tiền "gym đóng cửa" theo cấp brand: chỉ có người cần hoàn khi đây là chi nhánh dùng được CUỐI CÙNG của brand
      // (xem gym-closure-refund.service.ts). Còn chi nhánh khác thì danh sách rỗng và hội viên giữ quyền dùng gói.
      closureRefundScope(ownedGym),
      // "Thỏa thuận bị ảnh hưởng" = các dòng cấp chi nhánh còn sống của chi nhánh này (dòng đã gộp vào thỏa thuận brand
      // là superseded và không tự tính nữa) + các thỏa thuận brand ACCEPTED của brand của chi nhánh, mỗi cái cũng bao
      // chi nhánh này.
      Promise.all([
        prisma.gymPtCollaboration.count({ where: { gymId, status: 'ACCEPTED', supersededByAgreementId: null } }),
        ownedGym.brandId
          ? prisma.gymBrandPtAgreement.count({ where: { brandId: ownedGym.brandId, status: 'ACCEPTED' } })
          : Promise.resolve(0),
      ]).then(([legacy, brand]) => legacy + brand),
      paymentClient.getWallet('GYM', gymId).catch(() => null),
    ]);

    const unusedValueTotal = refundScope.refundable.reduce(
      (sum, m) => sum + membershipService.quoteRefund(m as any).refundAmount,
      0,
    );

    return {
      // Số hội viên thuộc diện hoàn tiền vì lần đóng này (0 khi brand còn chi nhánh khác dùng được).
      activeMembers: refundScope.refundable.length,
      unusedValueTotal,
      // Thêm cho UI: brand còn chi nhánh khác -> hội viên giữ quyền dùng gói ở đó, không có hoàn tiền.
      brandStillOperating: refundScope.brandStillOperating,
      otherUsableBranches: refundScope.otherUsableBranches,
      membersKeepingAccess: refundScope.membersKeepingAccess,
      activeCollaborations,
      walletBalance: Number(wallet?.availableBalance ?? 0) + Number(wallet?.pendingBalance ?? 0),
    };
  },

  /**
   * Vòng 4 / Phase C — danh sách kiểm duyệt gym của admin (trước giai đoạn này chưa có danh sách gym nào cho admin;
   * `status` để UI mặc định chỉ hiện hàng đợi PENDING_REVIEW).
   */
  async listAllForAdmin(status?: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'SUSPENDED') {
    return gymRepository.findAllForAdmin(status);
  },

  /**
   * Vòng 4 / Phase C3 — mục cần xử lý cho gym PERMANENTLY_CLOSED: những gym nào còn membership ACTIVE mà admin cần hoàn
   * tiền (qua refundByAdmin có sẵn, lý do GYM_CLOSED — không có logic hoàn tiền mới ở đây, chỉ là khả năng nhìn thấy).
   *
   * Membership cấp brand (gym-closure-refund.service.ts): `activeMembershipCount` chỉ > 0 khi brand KHÔNG còn chi nhánh
   * nào hội viên dùng được; khi đó nó là mọi membership ACTIVE của brand (mua ở chi nhánh nào cũng tính), được ghi cho
   * chi nhánh đóng vĩnh viễn SAU CÙNG của brand để một hội viên không bị liệt kê dưới nhiều dòng. Brand còn chi nhánh khác
   * -> 0 + `brandStillOperating`; chi nhánh đóng sớm hơn trong brand đã chết -> 0 + `listedUnderGymId` trỏ tới dòng giữ danh sách.
   */
  async listPermanentlyClosedNeedingReview() {
    const gyms = await gymRepository.findPermanentlyClosed();
    // Chi nhánh đóng vĩnh viễn sau cùng của mỗi brand (closedAt mới nhất, hòa thì id lớn hơn) — chỉ một dòng giữ danh sách.
    const closedAtKey = (g: { closedAt: Date | null; id: string }) => `${(g.closedAt?.getTime() ?? 0).toString().padStart(16, '0')}:${g.id}`;
    const lastClosedOfBrand = new Map<string, { id: string; key: string }>();
    for (const g of gyms) {
      if (!g.brandId) continue;
      const key = closedAtKey(g);
      const cur = lastClosedOfBrand.get(g.brandId);
      if (!cur || key > cur.key) lastClosedOfBrand.set(g.brandId, { id: g.id, key });
    }
    const withCounts = await Promise.all(
      gyms.map(async (gym) => {
        const scope = await closureRefundScope(gym);
        const holder = gym.brandId ? lastClosedOfBrand.get(gym.brandId) : undefined;
        const listedElsewhere = !scope.brandStillOperating && !!holder && holder.id !== gym.id;
        const activeMembershipCount = scope.brandStillOperating || listedElsewhere ? 0 : scope.refundable.length;
        return {
          ...gym,
          activeMembershipCount,
          brandStillOperating: scope.brandStillOperating,
          otherUsableBranches: scope.otherUsableBranches,
          membersKeepingAccess: scope.membersKeepingAccess,
          listedUnderGymId: listedElsewhere ? holder!.id : null,
        };
      }),
    );
    return withCounts;
  },
};
