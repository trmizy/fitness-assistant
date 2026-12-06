import { Prisma, ComplaintStatus } from '../generated/prisma';
import { prisma } from './prisma';

/**
 * GYM_MANAGEMENT master spec, Phase 5 — một bảng chung cho mọi nguồn khiếu nại (xem doc của schema.prisma về
 * GymComplaint). Không có logic nghiệp vụ ở đây — nó nằm ở complaint.service.ts.
 */
export const complaintRepository = {
  create(data: Prisma.GymComplaintUncheckedCreateInput) {
    return prisma.gymComplaint.create({ data });
  },

  findById(id: string) {
    return prisma.gymComplaint.findUnique({ where: { id } });
  },

  /** Admin-wide queue, optionally filtered by status. */
  listAll(status?: ComplaintStatus, page?: { limit?: number; offset?: number }) {
    return prisma.gymComplaint.findMany({
      where: status ? { status } : undefined,
      // id làm tiêu chí phá hòa giữ ranh giới trang ổn định khi hai khiếu nại cùng timestamp
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      ...(page?.limit !== undefined ? { take: page.limit } : {}),
      ...(page?.offset ? { skip: page.offset } : {}),
    });
  },

  count(status?: ComplaintStatus) {
    return prisma.gymComplaint.count({ where: status ? { status } : undefined });
  },

  /** Tab KHIẾU NẠI trên trang chi tiết của một partner. */
  listForPartner(partnerId: string) {
    return prisma.gymComplaint.findMany({ where: { partnerId }, orderBy: { createdAt: 'desc' } });
  },

  listForGym(gymId: string) {
    return prisma.gymComplaint.findMany({ where: { gymId }, orderBy: { createdAt: 'desc' } });
  },

  /** The reporting client's own "theo dõi trạng thái" list. */
  listForReporter(reporterUserId: string) {
    return prisma.gymComplaint.findMany({ where: { reporterUserId }, orderBy: { createdAt: 'desc' } });
  },

  update(id: string, data: Prisma.GymComplaintUpdateInput) {
    return prisma.gymComplaint.update({ where: { id }, data });
  },

  /**
   * Phòng thủ nhiều lớp cho route phục vụ ảnh riêng tư: ADMIN chỉ xem được một token ảnh khi nó thật sự đã được đính
   * vào một khiếu nại đã nộp (không phải khi còn là upload mồ côi chưa gắn vào đâu).
   */
  async existsWithPhotoToken(token: string): Promise<boolean> {
    const count = await prisma.gymComplaint.count({ where: { photoTokens: { has: token } } });
    return count > 0;
  },
};
