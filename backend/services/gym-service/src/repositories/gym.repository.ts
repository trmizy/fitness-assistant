import { prisma } from './prisma';
import { Prisma, GymStatus, GymOperationalStatus } from '../generated/prisma';
import { runAsCompatWriter } from './compat-writer';
import { publishStagedGymPhotosTx, wasNeverPublic } from '../services/gym-photo-lifecycle';

export const gymRepository = {
  async create(data: Prisma.GymCreateInput) {
    return runAsCompatWriter((tx) => tx.gym.create({ data }));
  },

  async findById(id: string) {
    return prisma.gym.findUnique({ where: { id } });
  },

  async update(id: string, data: Prisma.GymUpdateInput) {
    return runAsCompatWriter((tx) => tx.gym.update({ where: { id }, data }));
  },

  // Các lần đọc CÔNG KHAI (APPROVED VÀ open VÀ chủ không bị ẩn, chỉ tiện ích ACTIVE / ảnh PUBLISHED) nằm ở
  // services/gym-public.ts (`gymPublicRepository`) cạnh quy tắc hiển thị duy nhất — Listing Management B1.

  async findByOwner(ownerId: string) {
    return prisma.gym.findMany({
      where: { ownerId },
      include: { brand: true },
      orderBy: { createdAt: 'desc' },
    });
  },

  /**
   * Lần duyệt ĐẦU TIÊN của chi nhánh (DRAFT / PENDING_REVIEW / REJECTED -> APPROVED) cũng xuất bản các ảnh STAGED của
   * nó, trong cùng transaction — client chỉ thấy PUBLISHED, nên chi nhánh đã duyệt nếu không sẽ không có ảnh nào.
   */
  async updateStatus(id: string, status: GymStatus) {
    return runAsCompatWriter(async (tx) => {
      let firstApproval = false;
      if (status === 'APPROVED') {
        const current = await tx.gym.findUnique({ where: { id }, select: { status: true, listingVersion: true } });
        if (current && wasNeverPublic(current.status)) {
          await publishStagedGymPhotosTx(tx, id);
          // lần duyệt đầu LÀ tin đăng v1 (cùng quy tắc với hồ sơ đã duyệt của PT); duyệt lại không đổi gì
          firstApproval = current.listingVersion === 0;
        }
      }
      return tx.gym.update({
        where: { id },
        data: { status, ...(firstApproval ? { listingVersion: 1, listingPublishedAt: new Date() } : {}) },
      });
    });
  },

  /**
   * Hàng đợi kiểm duyệt của admin — mọi gym, tùy chọn lọc theo một trạng thái kiểm duyệt (hữu ích nhất với
   * PENDING_REVIEW, hàng đợi "cần xem lần đầu"). Vòng 4 / Phase C: trước đây không có danh sách gym nào cho admin.
   */
  async findAllForAdmin(status?: GymStatus) {
    return prisma.gym.findMany({
      where: status ? { status } : undefined,
      include: { brand: true },
      orderBy: { createdAt: 'desc' },
    });
  },

  /**
   * Vòng 4 / Phase C3 — "mục cần xử lý" cho gym đóng vĩnh viễn: admin cần thấy các gym này để chạy
   * refundByAdmin(reason: 'GYM_CLOSED') có sẵn trên membership còn ACTIVE ở đó. Không có logic hoàn tiền mới — chỉ làm
   * hiện ra gym nào cần.
   */
  async findPermanentlyClosed() {
    return prisma.gym.findMany({
      where: { operationalStatus: 'PERMANENTLY_CLOSED' },
      orderBy: { closedAt: 'desc' },
    });
  },

  /** Trạng thái (kiểm duyệt + vận hành) của các chi nhánh KHÁC trong cùng brand — để biết brand còn chi nhánh dùng được không (gym-closure-refund.service.ts). */
  async findOtherBranchStatuses(brandId: string, excludingGymId: string) {
    return prisma.gym.findMany({
      where: { brandId, id: { not: excludingGymId } },
      select: { id: true, status: true, operationalStatus: true },
    });
  },

  async setOperationalStatus(
    id: string,
    operationalStatus: GymOperationalStatus,
    extra: {
      closureReason?: string | null;
      closedAt?: Date | null;
      closedBy?: string | null;
      reopenedAt?: Date | null;
      expectedReopenAt?: Date | null;
    },
  ) {
    return runAsCompatWriter((tx) => tx.gym.update({ where: { id }, data: { operationalStatus, ...extra } }));
  },
};
