import { gymBranchDocumentRepository } from '../repositories/gym-branch-document.repository';
import { gymRepository } from '../repositories/gym.repository';
import { partnerRepository } from '../repositories/partner.repository';
import { partnerDiligenceService } from './partner-diligence.service';
import { gymService } from './gym.service';
import type { BranchDocumentType, PartnerDocumentStatus } from '../generated/prisma';

function err(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

/**
 * §95.4 — LEASE_OR_PROPERTY_DOC và FACILITY_PHOTOS luôn bắt buộc; chứng nhận PCCC không bắt buộc ở mọi địa phương, cùng
 * cách xử lý mà diligence.service.ts đã dành cho FIRE_SAFETY_CERTIFICATE ở cấp partner. Được export — bước kiểm lúc nộp
 * Phase 4 của gym-draft.service.ts dùng lại chúng thay vì một bản sao thứ hai dễ lệch.
 */
export const REQUIRED_DOC_TYPES: BranchDocumentType[] = ['LEASE_OR_PROPERTY_DOC', 'FACILITY_PHOTOS'];
export const ALL_DOC_TYPES: BranchDocumentType[] = ['LEASE_OR_PROPERTY_DOC', 'FIRE_SAFETY_CERTIFICATE', 'FACILITY_PHOTOS'];

/**
 * GYM_BRANCH_FORM_SPEC.md, Phase 3 — Bước 6 "Xác minh". §95.4: đây CHỈ là xác minh cấp chi nhánh (giấy tờ thuê / sở hữu
 * mặt bằng, chứng nhận PCCC, ảnh cơ sở) — không bao giờ là đăng ký kinh doanh / thuế / danh tính người đại diện cấp
 * partner, vốn đã thu một lần ở bước thẩm định partner (GymPartnerDocument). listForOwner cũng trả các giấy tờ cấp
 * partner đó, nhưng chặt chẽ chỉ như ngữ cảnh chỉ đọc (`partnerContext` bên dưới) — không gì ở đây ghi vào chúng.
 */
/**
 * Luôn trả đủ 3 dòng (kể cả chưa từng đụng tới), cùng kỷ luật "không bắt caller tự suy ra dòng thiếu" như
 * gymHoursService.getHours/partnerDiligenceService.listDocuments. Dùng chung bởi listForOwner/listForAdmin bên dưới —
 * khác biệt duy nhất giữa hai hàm là CÁCH lấy `ownerId` (danh tính của chính người gọi so với tra từ dòng gym).
 */
async function buildDocumentsView(gymId: string, ownerId: string) {
  const [existing, account] = await Promise.all([
    gymBranchDocumentRepository.listByGym(gymId),
    partnerRepository.findAccountByUserId(ownerId),
  ]);
  const byType = new Map(existing.map((d) => [d.docType, d]));
  const documents = ALL_DOC_TYPES.map(
    (docType) =>
      byType.get(docType) ?? {
        id: null,
        gymId,
        docType,
        required: REQUIRED_DOC_TYPES.includes(docType),
        fileToken: null,
        status: 'PENDING' as PartnerDocumentStatus,
        verifiedBy: null,
        verifiedAt: null,
      },
  );

  // §95.4 — ngữ cảnh chỉ đọc để chủ gym/admin thấy chủ của chi nhánh này không phải nộp lại thứ đã thu một lần ở bước
  // thẩm định partner. Dùng partnerDiligenceService.listDocuments (không phải lời gọi repository trần) chính vì cách nó
  // luôn đệm đủ 6 dòng. Mảng rỗng nếu chủ này vì lý do nào đó không có hồ sơ partner (gym cũ trước mô hình partner)
  // thay vì làm hỏng cả lời gọi.
  const partnerContext = account?.partnerId ? await partnerDiligenceService.listDocuments(account.partnerId) : [];

  return { documents, partnerContext, gymId };
}

export const gymBranchDocumentService = {
  async listForOwner(gymId: string, ownerId: string) {
    const gym = await gymService.getOwnedGym(gymId, ownerId);
    return buildDocumentsView(gymId, gym.ownerId);
  },

  /**
   * GYM_BRANCH_FORM_SPEC.md, Phase 6 — workspace duyệt của admin. Không kiểm quyền sở hữu (admin duyệt mọi gym);
   * ownerId được tra từ dòng gym thay vì danh tính của người gọi, chỉ để xác định giấy tờ của partner nào thuộc về
   * `partnerContext`.
   */
  async listForAdmin(gymId: string) {
    const gym = await gymRepository.findById(gymId);
    if (!gym) throw err('Gym not found', 404);
    return buildDocumentsView(gymId, gym.ownerId);
  },

  /** Chủ chi nhánh + loại giấy tờ hợp lệ — dùng trước khi cấp quyền tải lên (presign) và khi đính kèm. */
  async assertCanUpload(gymId: string, ownerId: string, docType: BranchDocumentType) {
    await gymService.getOwnedGym(gymId, ownerId);
    if (!ALL_DOC_TYPES.includes(docType)) throw err('Loại giấy tờ không hợp lệ', 400);
  },

  async attachFile(gymId: string, ownerId: string, docType: BranchDocumentType, fileToken: string) {
    await gymBranchDocumentService.assertCanUpload(gymId, ownerId, docType);
    if (!fileToken?.trim()) throw err('Chưa có tệp nào được tải lên', 400);
    // Tải lại làm mất mọi lần duyệt trước: tệp mới cần được xem lại từ đầu, không được lặng lẽ giữ trạng thái
    // VERIFIED/REJECTED cũ gắn vào byte khác.
    return gymBranchDocumentRepository.upsert(gymId, docType, {
      fileToken: fileToken.trim(),
      required: REQUIRED_DOC_TYPES.includes(docType),
      status: 'RECEIVED',
    });
  },
};
