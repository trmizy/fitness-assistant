import { prisma } from './prisma';
import type { WeekDay, DayScheduleType } from '../generated/prisma';

export const gymHoursRepository = {
  findByGym(gymId: string) {
    return prisma.gymOperatingHours.findMany({ where: { gymId } });
  },

  /**
   * Giờ mở cửa của NHIỀU chi nhánh trong MỘT truy vấn (trang chi tiết công khai cần giờ của mọi chi nhánh cùng
   * thương hiệu — không được gọi findByGym theo từng chi nhánh). Mỗi gymId trong `gymIds` đều có khoá trong Map;
   * chi nhánh chưa lưu dòng nào có mảng rỗng, đúng như findByGym trả [].
   */
  async findByGyms(gymIds: string[]) {
    const byGym = new Map<string, Awaited<ReturnType<typeof this.findByGym>>>();
    for (const id of gymIds) byGym.set(id, []);
    if (gymIds.length === 0) return byGym;
    const rows = await prisma.gymOperatingHours.findMany({ where: { gymId: { in: gymIds } } });
    for (const r of rows) byGym.get(r.gymId)?.push(r);
    return byGym;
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
