import { Prisma } from '../generated/prisma';
import { prisma } from './prisma';
import { APP_TIME_ZONE } from '../utils/local-day';

/**
 * Phân tích cho chủ gym (GET /owner/gyms/:gymId/analytics): mọi con số là GROUP BY / aggregate trong database, không
 * nạp từng dòng. Cùng quy ước thời gian với checkinRepository.countPerLocalDay: các cột timestamp là `timestamp(3)`
 * KHÔNG múi giờ giữ giờ treo tường UTC, nên ngày/giờ Việt Nam là `(col AT TIME ZONE 'UTC') AT TIME ZONE
 * 'Asia/Ho_Chi_Minh'`, và biên của khoảng được gửi dưới dạng text ISO ép sang `timestamp` (hậu tố múi giờ bị phép ép đó
 * bỏ qua) để không gì phụ thuộc TimeZone của session DB.
 *
 * "Membership đã trả" = status ACTIVE hoặc EXPIRED, đúng quy tắc "doanh số" của trang Finance
 * (financeExport.recognizedSales); chỉ dòng THẬT (quy tắc stats.membershipRepository.statsForGym áp). PENDING_PAYMENT /
 * PENDING_ISSUE / CANCELLED không bao giờ tính.
 */

/** Các status của một membership đã trả, đã giao (Finance "doanh số"). */
export const PAID_MEMBERSHIP_STATUSES = ['ACTIVE', 'EXPIRED'] as const;

const LOCAL = (col: string) => Prisma.raw(`((${col} AT TIME ZONE 'UTC') AT TIME ZONE '${APP_TIME_ZONE}')`);
const ts = (d: Date) => Prisma.sql`${d.toISOString()}::timestamp`;

export interface SalesDayRow { date: string; count: number; gross: number }
export interface SalesPlanRow { planId: string; name: string; count: number; gross: number }
export interface HeatCell { weekday: number; hour: number; count: number }
export interface RenewalCounts {
  ended: number;
  renewed: number;
  renewedSameBranch: number;
  matured: number;
  maturedRenewed: number;
}
export interface NewReturningRow { date: string; newCount: number; returningCount: number }

export const analyticsRepository = {
  /** Id các gym cùng brand với chi nhánh này (luôn gồm chính chi nhánh; chi nhánh đơn lẻ chỉ là chính nó). */
  async brandGymIds(gymId: string): Promise<string[]> {
    const gym = await prisma.gym.findUnique({ where: { id: gymId }, select: { brandId: true } });
    if (!gym?.brandId) return [gymId];
    const rows = await prisma.gym.findMany({ where: { brandId: gym.brandId }, select: { id: true } });
    const ids = rows.map((r) => r.id);
    return ids.includes(gymId) ? ids : [gymId, ...ids];
  },

  /**
   * Check-in theo thứ trong tuần ISO (1 = Thứ Hai .. 7 = Chủ Nhật) x giờ trong ngày (0..23), giờ Việt Nam, trong
   * [start, end). Đếm đúng các dòng mà tổng check-in của stats đếm (gym_check_ins không có cột data_origin), nên hai
   * nơi luôn khớp. Index: gym_check_ins(gym_id, created_at).
   */
  async checkinHeat(gymId: string, start: Date, end: Date): Promise<HeatCell[]> {
    const rows = await prisma.$queryRaw<{ weekday: number; hour: number; count: number }[]>(Prisma.sql`
      SELECT EXTRACT(ISODOW FROM ${LOCAL('created_at')})::int AS weekday,
             EXTRACT(HOUR FROM ${LOCAL('created_at')})::int AS hour,
             COUNT(*)::int AS count
        FROM gym_check_ins
       WHERE gym_id = ${gymId} AND created_at >= ${ts(start)} AND created_at < ${ts(end)}
       GROUP BY 1, 2`);
    return rows.map((r) => ({ weekday: Number(r.weekday), hour: Number(r.hour), count: Number(r.count) }));
  },

  /** Membership đã trả bán trong [start, end) (theo `created_at`, lúc mua), theo từng ngày Việt Nam. gross = SUM(price_at_purchase). */
  async salesPerDay(gymId: string, start: Date, end: Date): Promise<SalesDayRow[]> {
    const rows = await prisma.$queryRaw<{ date: string; count: number; gross: number }[]>(Prisma.sql`
      SELECT to_char(${LOCAL('created_at')}, 'YYYY-MM-DD') AS date,
             COUNT(*)::int AS count,
             COALESCE(SUM(price_at_purchase), 0)::float8 AS gross
        FROM gym_membership_contracts
       WHERE gym_id = ${gymId} AND data_origin = 'REAL' AND status IN ('ACTIVE', 'EXPIRED')
         AND created_at >= ${ts(start)} AND created_at < ${ts(end)}
       GROUP BY 1`);
    return rows.map((r) => ({ date: r.date, count: Number(r.count), gross: Number(r.gross) }));
  },

  /** Cùng các giao dịch bán, theo từng gói (tên đọc một lần mỗi gói từ dòng gói). Gross cao nhất trước. */
  async salesPerPlan(gymId: string, start: Date, end: Date): Promise<SalesPlanRow[]> {
    const rows = await prisma.$queryRaw<{ plan_id: string; name: string; count: number; gross: number }[]>(Prisma.sql`
      SELECT m.plan_id AS plan_id, p.name AS name, COUNT(*)::int AS count,
             COALESCE(SUM(m.price_at_purchase), 0)::float8 AS gross
        FROM gym_membership_contracts m
        JOIN gym_membership_plans p ON p.id = m.plan_id
       WHERE m.gym_id = ${gymId} AND m.data_origin = 'REAL' AND m.status IN ('ACTIVE', 'EXPIRED')
         AND m.created_at >= ${ts(start)} AND m.created_at < ${ts(end)}
       GROUP BY m.plan_id, p.name
       ORDER BY gross DESC, p.name ASC`);
    return rows.map((r) => ({ planId: r.plan_id, name: r.name, count: Number(r.count), gross: Number(r.gross) }));
  },

  /**
   * Phễu gia hạn của các membership của CHI NHÁNH NÀY có `end_date` rơi trong [start, end) và đã qua (`<= now`);
   * membership còn chạy chưa có kết quả.
   *   renewed            = cùng client có một membership THẬT đã trả khác của cùng BRAND mà `start_date` nằm trong [end_date, end_date + windowDays]. Xếp chồng membership bắt đầu bản gia hạn mua khi thẻ cũ còn chạy đúng tại end_date của nó, và thẻ mới của client đã lỡ hạn bắt đầu lúc mua, nên một quy tắc phủ "mua sớm", "mua đúng ngày" và "quay lại trong N ngày".
   *   renewedSameBranch  = tương tự, nhưng thẻ mới nằm đúng chi nhánh này.
   *   matured            = thẻ đã kết thúc mà cả cửa sổ đã qua (end_date + windowDays <= now): nhóm duy nhất mà "không gia hạn" là kết luận cuối.
   * Index: gym_membership_contracts(gym_id, status) cho tập đã kết thúc, (client_id, status) cho mỗi lần tra. Không
   * danh tính nào rời truy vấn.
   */
  async renewalCounts(gymId: string, brandGymIds: readonly string[], start: Date, end: Date, now: Date, windowDays: number): Promise<RenewalCounts> {
    const rows = await prisma.$queryRaw<RenewalCounts[]>(Prisma.sql`
      WITH ended AS (
        SELECT m.id, m.end_date,
               COALESCE(r.renewed, false) AS renewed,
               COALESCE(r.renewed_branch, false) AS renewed_branch,
               (m.end_date + (${windowDays}::int * INTERVAL '1 day') <= ${ts(now)}) AS is_matured
          FROM gym_membership_contracts m
          LEFT JOIN LATERAL (
            SELECT true AS renewed, COALESCE(bool_or(n.gym_id = m.gym_id), false) AS renewed_branch
              FROM gym_membership_contracts n
             WHERE n.client_id = m.client_id AND n.id <> m.id
               AND n.gym_id IN (${Prisma.join(brandGymIds)})
               AND n.data_origin = 'REAL' AND n.status IN ('ACTIVE', 'EXPIRED')
               AND n.start_date >= m.end_date
               AND n.start_date <= m.end_date + (${windowDays}::int * INTERVAL '1 day')
            HAVING COUNT(*) > 0
          ) r ON true
         WHERE m.gym_id = ${gymId} AND m.data_origin = 'REAL' AND m.status IN ('ACTIVE', 'EXPIRED')
           AND m.end_date >= ${ts(start)} AND m.end_date < ${ts(end)} AND m.end_date <= ${ts(now)}
      )
      SELECT COUNT(*)::int AS "ended",
             (COUNT(*) FILTER (WHERE renewed))::int AS "renewed",
             (COUNT(*) FILTER (WHERE renewed_branch))::int AS "renewedSameBranch",
             (COUNT(*) FILTER (WHERE is_matured))::int AS "matured",
             (COUNT(*) FILTER (WHERE is_matured AND renewed))::int AS "maturedRenewed"
        FROM ended`);
    const r = rows[0];
    return {
      ended: Number(r?.ended ?? 0),
      renewed: Number(r?.renewed ?? 0),
      renewedSameBranch: Number(r?.renewedSameBranch ?? 0),
      matured: Number(r?.matured ?? 0),
      maturedRenewed: Number(r?.maturedRenewed ?? 0),
    };
  },

  /**
   * Membership đã trả bán trong [start, end) chia theo từng ngày Việt Nam thành MỚI (client chưa có membership THẬT đã
   * trả nào trước đó của brand này) và QUAY LẠI (đã có). "Trước đó" = mua sớm hơn, hòa thì xét id, nên trong hai thẻ
   * cùng thời điểm đúng một cái là mới.
   */
  async newVsReturningPerDay(gymId: string, brandGymIds: readonly string[], start: Date, end: Date): Promise<NewReturningRow[]> {
    const rows = await prisma.$queryRaw<{ date: string; new_count: number; returning_count: number }[]>(Prisma.sql`
      SELECT to_char(${LOCAL('x.created_at')}, 'YYYY-MM-DD') AS date,
             (COUNT(*) FILTER (WHERE NOT x.had_prior))::int AS new_count,
             (COUNT(*) FILTER (WHERE x.had_prior))::int AS returning_count
        FROM (
          SELECT m.created_at,
                 EXISTS (
                   SELECT 1 FROM gym_membership_contracts p
                    WHERE p.client_id = m.client_id AND p.id <> m.id
                      AND p.gym_id IN (${Prisma.join(brandGymIds)})
                      AND p.data_origin = 'REAL' AND p.status IN ('ACTIVE', 'EXPIRED')
                      AND (p.created_at < m.created_at OR (p.created_at = m.created_at AND p.id < m.id))
                 ) AS had_prior
            FROM gym_membership_contracts m
           WHERE m.gym_id = ${gymId} AND m.data_origin = 'REAL' AND m.status IN ('ACTIVE', 'EXPIRED')
             AND m.created_at >= ${ts(start)} AND m.created_at < ${ts(end)}
        ) x
       GROUP BY 1`);
    return rows.map((r) => ({ date: r.date, newCount: Number(r.new_count), returningCount: Number(r.returning_count) }));
  },
};
