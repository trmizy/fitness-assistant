import { prisma } from './prisma';

/**
 * GYM_BRANCH_FORM_SPEC.md, Phase 3 — Bước 5 "Ảnh". Thư viện công khai — không có lần đọc nào bị chặn bởi xác thực, khác
 * complaint-photos/branch-documents (xem các repository/controller đó cho phía riêng tư).
 */
export const gymPhotoRepository = {
  /**
   * Listing Management B2: ảnh DISCARDED (tệp đã xóa) không bao giờ xuất hiện; `statuses` thu hẹp thêm (danh sách của
   * chủ gym chỉ có STAGED + PUBLISHED — ảnh RETIRED không còn thuộc thư viện của chi nhánh).
   */
  listByGym(gymId: string, statuses?: Array<'STAGED' | 'PUBLISHED' | 'RETIRED'>) {
    return prisma.gymPhoto.findMany({
      where: { gymId, status: statuses ? { in: statuses } : { not: 'DISCARDED' } },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
  },

  findById(id: string) {
    return prisma.gymPhoto.findUnique({ where: { id } });
  },

  countByGym(gymId: string) {
    return prisma.gymPhoto.count({ where: { gymId } });
  },

  create(data: { gymId: string; fileName: string; sortOrder: number; isCover: boolean }) {
    return prisma.gymPhoto.create({ data });
  },

  delete(id: string) {
    return prisma.gymPhoto.delete({ where: { id } });
  },

  /** Đúng một ảnh có isCover=true tại một thời điểm — bỏ cờ mọi ảnh khác của gym này trước
   * khi đặt cờ ảnh mới, trong cùng một transaction. */
  async setCover(gymId: string, photoId: string) {
    return prisma.$transaction([
      prisma.gymPhoto.updateMany({ where: { gymId }, data: { isCover: false } }),
      prisma.gymPhoto.update({ where: { id: photoId }, data: { isCover: true } }),
    ]);
  },

  updateSortOrder(id: string, sortOrder: number) {
    return prisma.gymPhoto.update({ where: { id }, data: { sortOrder } });
  },
};
