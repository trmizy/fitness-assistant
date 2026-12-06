import { gymRepository } from '../repositories/gym.repository';
import { prisma } from '../repositories/prisma';
import { withCompatWriter } from '../repositories/compat-writer';
import { replaceDraftSystemAmenitiesTx } from './gym-amenity.service';
import { applyAmenitySelectionTx, hasSelection, selectionCountsTx, type AmenitySelectionInput } from './gym-amenity-selection.service';
import {
  LEGACY_NO_HEADER,
  amenitiesRequired,
  amenitiesRequiredError,
  clearLegacyNoAmenitiesTx,
  createdFlowVersionData,
  recordLegacyCompatTx,
  recordLegacyRejectedEvent,
  type LegacyCompatAction,
  type ListingCompat,
} from './legacy-compat.service';
import { brandService } from './brand.service';
import { gymCreateSchema } from '../schemas/gym.schemas';
import { gymHoursService } from './gym-hours.service';
import { gymBranchDocumentRepository } from '../repositories/gym-branch-document.repository';
import { REQUIRED_DOC_TYPES } from './gym-branch-document.service';
import { gymBranchReviewRepository } from '../repositories/gym-branch-review.repository';

function err(message: string, status: number, issues?: { field: string; message: string }[]) {
  return Object.assign(new Error(message), { status, issues });
}

const TOTAL_STEPS = 7;

/** Bằng chứng legacy-compat của một request bản nháp chi nhánh (sự kiện ACCEPTED + legacy_client_at), trong transaction nghiệp vụ. */
function acceptedEvent(tx: Parameters<typeof recordLegacyCompatTx>[0], gymId: string, ownerId: string, compat: ListingCompat, action: LegacyCompatAction, legacyNoAmenities?: boolean) {
  return recordLegacyCompatTx(tx, {
    action,
    entityType: 'GYM',
    entityId: gymId,
    actorUserId: ownerId,
    flowHeader: compat.flowHeader,
    clientHeader: compat.clientHeader,
    outcome: 'ACCEPTED',
    legacyNoAmenities,
  });
}

/**
 * GYM_BRANCH_FORM_SPEC.md, Phase 1 — cơ chế bản nháp/tự lưu/tiếp tục của khung wizard "Thêm chi nhánh". Tách khỏi
 * gym.service.ts (đã lớn) vì đây là mối quan tâm thật sự riêng: mọi thứ ở đây thao tác trên một dòng `GymStatus.DRAFT`
 * KHÔNG kiểm trường nào cho tới `submitForReview` — kỷ luật ngược hẳn với phần còn lại của gym.service.ts, vốn kiểm qua
 * `gymCreateSchema`/`gymUpdateSchema` ở tầng HTTP trước khi tới hàm service. Trường của bản nháp được tin chính vì
 * chúng chưa thật — không đâu đọc dữ liệu của gym DRAFT ở nơi dữ liệu chi nhánh thật được đọc (danh sách công khai, mua
 * membership, check-in — tất cả đã lọc về APPROVED, còn PENDING_REVIEW/REJECTED/SUSPENDED đã bị loại khỏi cùng các lần
 * đọc đó, nên DRAFT không cần logic loại trừ mới ở đâu cả).
 */
const DEFAULT_DRAFT_NAME = 'Chi nhánh mới';

export const gymDraftService = {
  /** "Thêm chi nhánh" — một cú nhấp, không trường bắt buộc, khớp phép kiểm điều kiện đầu của §3. */
  async createDraft(ownerId: string, compat: ListingCompat = LEGACY_NO_HEADER) {
    const existingBrands = await brandService.listOwned(ownerId);
    const brand = existingBrands[0];
    if (!brand) {
      throw err('Bạn cần hoàn tất thiết lập thương hiệu trước khi tạo chi nhánh', 400);
    }
    // C3-11: wizard web POST route này khi mount /gym-owner/gyms/wizard (không có :id), nên chỉ mở trang cũng sinh một
    // dòng mới mỗi lần. Với client MỚI (X-Gymini-Listing-Flow >= 2: web), bản nháp CHƯA ĐỤNG TỚI — tên mặc định, chưa
    // nhập gì, chưa đính kèm gì, tạo bởi cùng flow version — được dùng lại. Client CŨ (APK) giữ một bản nháp cho mỗi
    // lần "tạo" tường minh như trước, nên bằng chứng compat theo từng request (plan 12.14) không đổi với nó.
    if (compat.flowVersion !== null) {
      const candidates = await prisma.gym.findMany({
        where: {
          ownerId,
          brandId: brand.id,
          status: 'DRAFT',
          name: DEFAULT_DRAFT_NAME,
          address: '',
          description: null,
          city: null,
          provinceCode: null,
          wardCode: null,
          latitude: null,
          longitude: null,
          locationNote: null,
          phone: null,
          email: null,
          pendingName: null,
          pendingAddress: null,
          changesRequestedAt: null,
          createdFlowVersion: compat.flowVersion,
          OR: [{ wizardStep: null }, { wizardStep: 1 }],
          photos: { none: {} },
          amenities: { none: {} },
          amenityProposals: { none: {} },
          operatingHours: { none: {} },
          branchDocuments: { none: {} },
          reviewIssues: { none: {} },
        },
        orderBy: { createdAt: 'asc' },
        take: 20,
      });
      const untouched = candidates.find((g) => g.facilities.length === 0);
      if (untouched) return untouched;
    }
    return prisma.$transaction(async (tx) => {
      await withCompatWriter(tx);
      const created = await tx.gym.create({
        data: {
          ownerId,
          name: DEFAULT_DRAFT_NAME,
          address: '',
          status: 'DRAFT',
          wizardStep: 1,
          // Listing Management B3: chi nhánh do client mới bắt đầu là chi nhánh flow-2.
          ...createdFlowVersionData(compat),
          brand: { connect: { id: brand.id } },
        },
      });
      await acceptedEvent(tx, created.id, ownerId, compat, 'BRANCH_DRAFT_CREATE');
      return tx.gym.findUniqueOrThrow({ where: { id: created.id } });
    });
  },

  async getOwnedDraft(gymId: string, ownerId: string) {
    const gym = await gymRepository.findById(gymId);
    if (!gym || gym.ownerId !== ownerId) throw err('Không tìm thấy chi nhánh', 404);
    if (gym.status !== 'DRAFT') throw err('Chi nhánh này không còn ở trạng thái nháp', 409);
    return gym;
  },

  /**
   * Lưu từng phần, không kiểm — mọi trường đều tùy chọn, không kiểm độ dài tối thiểu/định dạng. Chỉ có hai thứ được ép
   * ở đây: quyền sở hữu và "vẫn thực sự là bản nháp" (sửa chi nhánh đã nộp đi qua updateOwnedGym thường, có kiểm).
   */
  async updateDraft(
    gymId: string,
    ownerId: string,
    data: Partial<{
      name: string;
      description: string;
      address: string;
      city: string;
      phone: string;
      email: string;
      provinceCode: number | null;
      wardCode: number | null;
      latitude: number | null;
      longitude: number | null;
      locationNote: string;
      facilities: string[];
      wizardStep: number;
    }> &
      AmenitySelectionInput,
    compat: ListingCompat = LEGACY_NO_HEADER,
  ) {
    const gym = await this.getOwnedDraft(gymId, ownerId);
    const patch: Record<string, unknown> = {};
    // `facilities` cố ý KHÔNG nằm trong danh sách này: nó chỉ là bản phản chiếu của gym_amenities (Listing Management
    // B4) và chỉ được ghi bởi syncFacilitiesMirrorTx — lựa chọn của wizard đi vào gym_amenities bên dưới.
    for (const key of ['name', 'description', 'address', 'city', 'phone', 'email', 'provinceCode', 'wardCode', 'latitude', 'longitude', 'locationNote'] as const) {
      if (data[key] !== undefined) patch[key] = data[key];
    }
    if (data.wizardStep !== undefined) {
      const requested = Math.max(1, Math.min(TOTAL_STEPS, Math.trunc(data.wizardStep)));
      // §9/§10 — một mốc cao nhất đơn điệu, không phải "chỗ chủ gym đang đứng": quay lại xem bước trước (nút Back, hoặc
      // bấm một mục đã mở khóa trên thanh bên) không được khóa lại các bước đã tới, và làm mới trang phải tiếp tục ở
      // điểm xa nhất đã đạt, không bắt bấm lại qua các bước đã mở khóa.
      patch.wizardStep = Math.max(gym.wizardStep ?? 1, requested);
    }
    const selection: AmenitySelectionInput = { amenityIds: data.amenityIds, proposals: data.proposals, proposalIds: data.proposalIds };
    return prisma.$transaction(async (tx) => {
      await withCompatWriter(tx);
      await tx.gym.update({ where: { id: gymId }, data: patch });
      // `amenityIds` (bước tiện ích) là chuẩn; các nhãn `facilities` cũ chỉ áp dụng khi nó vắng.
      if (data.facilities !== undefined && data.amenityIds === undefined) await replaceDraftSystemAmenitiesTx(tx, gymId, data.facilities);
      if (hasSelection(selection)) await applyAmenitySelectionTx(tx, gym, ownerId, selection);
      if (data.facilities !== undefined || hasSelection(selection)) {
        const counts = await selectionCountsTx(tx, gym);
        if (counts.amenityCount + counts.pendingProposalCount > 0) await clearLegacyNoAmenitiesTx(tx, 'GYM', gymId);
      }
      await acceptedEvent(tx, gymId, ownerId, compat, 'BRANCH_DRAFT_SAVE');
      return tx.gym.findUniqueOrThrow({ where: { id: gymId } });
    });
  },

  /**
   * §34 — kiểm đầy đủ, liệt kê chính xác thứ còn thiếu thay vì lỗi chung chung ("còn 3 mục bắt buộc", mỗi mục có [Đi
   * tới mục đó] riêng). Kiểm trạng thái ĐÃ LƯU HIỆN TẠI của bản nháp (không phải body request mới — chủ gym đã lưu mọi
   * thứ qua updateDraft/gymHoursService.setHours suốt quá trình). Gom mọi phép kiểm thất bại vào một danh sách `issues`
   * thay vì dừng ở cái đầu tiên, để chủ gym thấy hết những gì còn thiếu trong một lần, không phải sửa một mục rồi mới
   * được báo mục kế.
   */
  async submitForReview(gymId: string, ownerId: string, compat: ListingCompat = LEGACY_NO_HEADER) {
    const gym = await this.getOwnedDraft(gymId, ownerId);
    const needAmenities = amenitiesRequired(compat, gym.createdFlowVersion);
    const issues: { field: string; message: string }[] = [];

    const result = gymCreateSchema.safeParse({
      name: gym.name,
      description: gym.description ?? undefined,
      address: gym.address,
      city: gym.city ?? undefined,
      phone: gym.phone ?? undefined,
      email: gym.email ?? undefined,
      provinceCode: gym.provinceCode,
      wardCode: gym.wardCode,
      latitude: gym.latitude,
      longitude: gym.longitude,
    });
    if (!result.success) {
      issues.push(...result.error.issues.map((i) => ({ field: String(i.path[0] ?? ''), message: i.message })));
    }

    try {
      await gymHoursService.assertReadyForSubmit(gymId);
    } catch (e: any) {
      issues.push({ field: 'operatingHours', message: e.message });
    }

    // GYM_BRANCH_FORM_SPEC.md, Phase 4 — mở rộng phép kiểm lúc nộp sang các giấy tờ bắt buộc của Bước 6 (§95.4:
    // LEASE_OR_PROPERTY_DOC + FACILITY_PHOTOS; PCCC vẫn tùy chọn). Dòng thiếu (chưa từng đụng) được tính như dòng không
    // có fileToken — cả hai nghĩa là "thật sự chưa tải lên".
    const existingDocs = await gymBranchDocumentRepository.listByGym(gymId);
    const uploadedTypes = new Set(existingDocs.filter((d) => d.fileToken).map((d) => d.docType));
    for (const docType of REQUIRED_DOC_TYPES) {
      if (!uploadedTypes.has(docType)) {
        issues.push({ field: 'verification', message: `Còn thiếu giấy tờ bắt buộc: ${docType}` });
      }
    }

    if (issues.length > 0) {
      // Mọi mục thiếu trong một câu trả lời; tiện ích cũng được liệt kê khi client này phải cung cấp chúng.
      if (needAmenities) {
        const counts = await selectionCountsTx(prisma, gym);
        if (counts.amenityCount + counts.pendingProposalCount === 0) {
          issues.push({ field: 'amenities', message: 'Hãy chọn ít nhất một tiện ích cho chi nhánh' });
        }
      }
      throw err('Hồ sơ chi nhánh chưa đầy đủ', 400, issues);
    }
    let updated;
    try {
      updated = await prisma.$transaction(async (tx) => {
        await withCompatWriter(tx);
        await tx.$queryRaw`SELECT id FROM gyms WHERE id = ${gymId} FOR UPDATE`;
        const counts = await selectionCountsTx(tx, gym);
        const total = counts.amenityCount + counts.pendingProposalCount;
        if (total === 0 && needAmenities) throw amenitiesRequiredError(compat);
        await tx.gym.update({
          where: { id: gymId },
          data: { status: 'PENDING_REVIEW', pendingName: gym.name, pendingAddress: gym.address, wizardStep: null },
        });
        await acceptedEvent(tx, gymId, ownerId, compat, 'BRANCH_DRAFT_SUBMIT', total === 0);
        if (total > 0) await clearLegacyNoAmenitiesTx(tx, 'GYM', gymId);
        return tx.gym.findUniqueOrThrow({ where: { id: gymId } });
      });
    } catch (e) {
      if ((e as { code?: string })?.code === 'AMENITIES_REQUIRED' && !compat.newClient) {
        await recordLegacyRejectedEvent({
          action: 'BRANCH_DRAFT_SUBMIT',
          entityType: 'GYM',
          entityId: gymId,
          actorUserId: ownerId,
          flowHeader: compat.flowHeader,
          clientHeader: compat.clientHeader,
        });
      }
      throw e;
    }
    // GYM_BRANCH_FORM_SPEC.md, Phase 4 — lần nộp lại thành công là thời điểm duy nhất việc giải quyết xảy ra: chủ gym
    // đã sửa mọi thứ qua bao nhiêu bước cần, rồi nộp một lần. Đơn giản và đúng hơn việc cố tự phát hiện "vấn đề của
    // danh mục NÀY đã được xử lý chưa" ở từng lần sửa trường.
    await gymBranchReviewRepository.resolveAllOpen(gymId);
    return updated;
  },
};
