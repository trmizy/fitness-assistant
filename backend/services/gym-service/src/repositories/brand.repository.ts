import { prisma } from './prisma';
import { Prisma } from '../generated/prisma';

export const brandRepository = {
  async create(data: Prisma.GymBrandCreateInput) {
    return prisma.gymBrand.create({ data });
  },

  async findById(id: string) {
    return prisma.gymBrand.findUnique({ where: { id } });
  },

  async findByOwner(ownerId: string) {
    return prisma.gymBrand.findMany({ where: { ownerId }, orderBy: { createdAt: 'desc' } });
  },

  /** Một brand cùng các chi nhánh của nó — view quản lý chi nhánh của chủ gym. */
  async findByIdWithBranches(id: string) {
    return prisma.gymBrand.findUnique({
      where: { id },
      include: { branches: { orderBy: { createdAt: 'asc' } } },
    });
  },

  async update(id: string, data: Prisma.GymBrandUpdateInput) {
    return prisma.gymBrand.update({ where: { id }, data });
  },

  /**
   * Vòng 4 / Phase C1 — danh sách kiểm duyệt brand của admin (trước giai đoạn này chưa có danh sách brand nào cho
   * admin).
   */
  async findAllForAdmin() {
    return prisma.gymBrand.findMany({ orderBy: { createdAt: 'desc' } });
  },
};
