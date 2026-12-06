import { prisma } from './prisma';
import type { WeekDay, DayScheduleType } from '../generated/prisma';

export const gymHoursRepository = {
  findByGym(gymId: string) {
    return prisma.gymOperatingHours.findMany({ where: { gymId } });
  },

  /**
   * Thay cả 7 ngày trong một transaction — giao diện sửa luôn lưu cả tuần cùng lúc (spec không có thao tác lưu từng
   * ngày), nên không có ca "upsert từng phần" nào đáng hỗ trợ. `deleteMany` + `createMany` trong một transaction đơn
   * giản hơn 7 upsert riêng lẻ và nguyên tử không kém.
   */
  async replaceAll(gymId: string, rows: { day: WeekDay; type: DayScheduleType; openMinute: number | null; closeMinute: number | null }[]) {
    return prisma.$transaction([
      prisma.gymOperatingHours.deleteMany({ where: { gymId } }),
      prisma.gymOperatingHours.createMany({ data: rows.map((r) => ({ gymId, ...r })) }),
    ]);
  },
};
