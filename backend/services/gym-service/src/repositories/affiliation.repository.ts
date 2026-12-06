import { Prisma } from '../generated/prisma';
import { prisma } from './prisma';

export const affiliationRepository = {
  async create(data: Prisma.GymTrainerAffiliationCreateInput) {
    return prisma.gymTrainerAffiliation.create({ data });
  },

  async findById(id: string) {
    return prisma.gymTrainerAffiliation.findUnique({ where: { id } });
  },

  async update(id: string, data: Prisma.GymTrainerAffiliationUpdateInput) {
    return prisma.gymTrainerAffiliation.update({ where: { id }, data });
  },

  // Công khai, không xác thực (GET /gyms/:gymId/trainers) — select tường minh, không phải cả dòng: `commissionRate` là
  // phần chiết khấu đã thương lượng của gym và `invitedBy` là user id của chủ gym. Cả hai đều không phải thông tin công
  // khai; cột mới phải được bật tường minh ở đây, không lộ theo mặc định.
  async findPublicByGym(gymId: string) {
    return prisma.gymTrainerAffiliation.findMany({
      where: { gymId, status: 'ACTIVE', visibility: 'PUBLIC' },
      select: {
        id: true,
        gymId: true,
        ptId: true,
        status: true,
        employmentType: true,
        visibility: true,
        joinedAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  },

  async findByPT(ptId: string) {
    return prisma.gymTrainerAffiliation.findMany({ where: { ptId }, orderBy: { createdAt: 'desc' } });
  },

  async findPendingByPT(ptId: string) {
    return prisma.gymTrainerAffiliation.findMany({ where: { ptId, status: 'PENDING' } });
  },
};
