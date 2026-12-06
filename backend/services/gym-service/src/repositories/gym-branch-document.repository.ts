import { prisma } from './prisma';
import type { BranchDocumentType, PartnerDocumentStatus } from '../generated/prisma';

/**
 * Cùng dạng upsert mỗi-loại-một-dòng với các hàm giấy tờ partner của diligence.repository.ts — phản chiếu có chủ đích;
 * xem doc của GymBranchDocument trong schema về lý do đây là bảng riêng thay vì dùng lại GymPartnerDocument.
 */
export const gymBranchDocumentRepository = {
  listByGym(gymId: string) {
    return prisma.gymBranchDocument.findMany({ where: { gymId }, orderBy: { docType: 'asc' } });
  },

  findByGymAndType(gymId: string, docType: BranchDocumentType) {
    return prisma.gymBranchDocument.findUnique({ where: { gymId_docType: { gymId, docType } } });
  },

  upsert(
    gymId: string,
    docType: BranchDocumentType,
    data: { fileToken?: string | null; required?: boolean; status?: PartnerDocumentStatus },
  ) {
    return prisma.gymBranchDocument.upsert({
      where: { gymId_docType: { gymId, docType } },
      create: { gymId, docType, ...data },
      update: data,
    });
  },

  /**
   * Phòng thủ nhiều lớp cho nhánh admin của route phục vụ riêng tư — cùng dạng với
   * complaintRepository.existsWithPhotoToken.
   */
  existsWithFileToken(token: string) {
    return prisma.gymBranchDocument.findFirst({ where: { fileToken: token } }).then((d) => !!d);
  },
};
