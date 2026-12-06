import { Prisma } from '../generated/prisma';
import { prisma } from './prisma';
import { APP_TIME_ZONE } from '../utils/local-day';

export const checkinRepository = {
  async listForGym(gymId: string, limit = 50) {
    return prisma.gymCheckIn.findMany({
      where: { gymId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  },

  /**
   * Check-in của một chi nhánh theo từng ngày lịch ĐỊA PHƯƠNG (Asia/Ho_Chi_Minh) trong [start, end), đếm bằng SQL —
   * không nạp dòng nào, nên con số chính xác dù chi nhánh có bao nhiêu lượt (endpoint danh sách bị giới hạn 50 dòng).
   *
   * `created_at` là `timestamp(3)` KHÔNG múi giờ giữ giờ treo tường UTC (cách Prisma ghi một Date), nên ngày là
   * `(created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh'` — phép đầu khai báo giá trị lưu là UTC, phép sau
   * chuyển nó sang giờ treo tường VN. Biên được gửi dưới dạng text ISO ép sang `timestamp` (hậu tố múi giờ bị phép ép
   * bỏ qua), nên phép so sánh không bao giờ phụ thuộc cài đặt TimeZone của session DB.
   */
  async countPerLocalDay(gymId: string, start: Date, end: Date): Promise<Map<string, number>> {
    const rows = await prisma.$queryRaw<{ day: string; count: number }[]>(Prisma.sql`
      SELECT to_char((created_at AT TIME ZONE 'UTC') AT TIME ZONE ${APP_TIME_ZONE}, 'YYYY-MM-DD') AS day,
             COUNT(*)::int AS count
      FROM gym_check_ins
      WHERE gym_id = ${gymId}
        AND created_at >= ${start.toISOString()}::timestamp
        AND created_at < ${end.toISOString()}::timestamp
      GROUP BY 1`);
    return new Map(rows.map((r) => [r.day, Number(r.count)]));
  },
};
