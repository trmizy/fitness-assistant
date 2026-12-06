import { gymService } from './gym.service';
import { resolveStatsRange, shiftLocalDate } from './gym-stats.service';
import { analyticsRepository, PAID_MEMBERSHIP_STATUSES, type NewReturningRow, type RenewalCounts } from '../repositories/analytics.repository';
import { paymentClient } from '../clients/payment.client';
import { logger } from '@gym-coach/shared';
import { APP_TIME_ZONE, localDateOf, windowOfLocalDate } from '../utils/local-day';

/**
 * Dữ liệu biểu đồ cho dashboard chủ gym: GET /owner/gyms/:gymId/analytics?from=YYYY-MM-DD&to=YYYY-MM-DD. Cùng quy tắc
 * khoảng thời gian với /stats (resolveStatsRange: hai biên đều tính ngày Việt Nam, mặc định 7 ngày gần nhất, tối đa 92
 * ngày). Chỉ đọc. Mỗi phần là null khi vai trò người gọi không được đọc (controller quyết định `visibility`), y như
 * /stats.
 *
 * ĐỊNH NGHĨA (cũng được trả trong response ở chỗ con số có thể bị hiểu sai):
 *  - heatmap: các dòng GymCheckIn (tất cả, cùng những dòng stats đếm), thứ x giờ Việt Nam; thứ 1 = Thứ Hai .. 7 = Chủ Nhật.
 *  - sales: membership đã trả = status ACTIVE hoặc EXPIRED và data_origin REAL ("doanh số" của trang Finance: recognizedSales). Tính theo `created_at` (lúc mua) theo ngày Việt Nam. gross = Σ price_at_purchase (giá niêm yết, KHÔNG phải thu nhập của gym — xem netIncome).
 *  - netIncome: sổ cái ví gym như payment-service báo (xem gym-membership-income.service.ts); gym-service không tính gì.
 *  - renewal: xem RENEWAL_WINDOW_DAYS và analyticsRepository.renewalCounts / newVsReturningPerDay.
 */

/** Client mua lại trong vòng chừng này ngày sau khi một membership kết thúc thì tính là gia hạn. 30 = một chu kỳ tháng, độ dài gói phổ biến. */
export const RENEWAL_WINDOW_DAYS = 30;

const round = (v: number, digits = 4) => Math.round(v * 10 ** digits) / 10 ** digits;
const ratio = (num: number, den: number): number | null => (den > 0 ? round(num / den) : null);

export interface AnalyticsVisibility {
  /** checkin.list */
  heatmap: boolean;
  /** membership.full | membership.sales (doanh số + gia hạn; không phần nào mang danh tính) */
  memberships: boolean;
  /** finance.wallet.view */
  netIncome: boolean;
}

export type AnalyticsSection = 'netIncome';

export interface GymAnalytics {
  gymId: string;
  timeZone: string;
  from: string;
  to: string;
  today: string;
  heatmap: {
    total: number;
    /** matrix[thứ - 1][giờ]: hàng Thứ Hai..Chủ Nhật, 24 cột 0..23, giờ Việt Nam. */
    matrix: number[][];
    byHour: number[];
    byWeekday: number[];
    peak: { weekday: number; hour: number; count: number } | null;
  } | null;
  sales: {
    statusesCounted: string[];
    dateBasis: 'PURCHASE_DATE';
    total: { count: number; gross: number };
    daily: { date: string; count: number; gross: number }[];
    byPlan: { planId: string; name: string; count: number; gross: number }[];
  } | null;
  renewal: {
    windowDays: number;
    scope: 'BRAND';
    ended: number;
    renewed: number;
    renewedSameBranch: number;
    /** thẻ đã kết thúc mà cửa sổ gia hạn đã qua: nhóm mà "không gia hạn" là kết luận cuối. */
    settled: number;
    settledRenewed: number;
    /** đã kết thúc, chưa gia hạn, cửa sổ còn mở: chưa quyết định. */
    open: number;
    /** renewed / số đã kết thúc tính tới nay (null khi chưa có gì kết thúc). Thiên cao với thẻ gần đây (gia hạn thấy ngay, còn việc lỡ hạn chỉ thấy sau cửa sổ). */
    rate: number | null;
    /** settledRenewed / settled (null khi chưa có thẻ nào đã chốt): tỷ lệ không thiên lệch. */
    settledRate: number | null;
    newVsReturning: {
      newMembers: number;
      returningMembers: number;
      daily: { date: string; new: number; returning: number }[];
    };
  } | null;
  netIncome: {
    source: 'PAYMENT_LEDGER';
    walletFound: boolean;
    dateBasis: 'LEDGER_ENTRY_DATE';
    totals: Record<string, number>;
    daily: { date: string; sales: number; grossPrice: number; gymShare: number; feeAtSale: number; referralCommission: number; adjustments: number; net: number }[];
  } | null;
  /** Các phần người gọi được đọc nhưng chưa tạo được lúc này (payment-service không liên lạc được): hiện là lỗi, không bao giờ là 0. */
  unavailable: AnalyticsSection[];
}

export const gymAnalyticsService = {
  async getAnalytics(
    gymId: string,
    ownerId: string,
    query: { from?: unknown; to?: unknown },
    visibility: AnalyticsVisibility,
    now: Date = new Date(),
  ): Promise<GymAnalytics> {
    await gymService.getOwnedGym(gymId, ownerId);
    const range = resolveStatsRange(query, now);
    const start = windowOfLocalDate(range.from).start;
    const end = windowOfLocalDate(range.to).end;
    const dates = Array.from({ length: range.days }, (_, i) => shiftLocalDate(range.from, i));
    const unavailable: AnalyticsSection[] = [];

    const heatmapP = visibility.heatmap ? analyticsRepository.checkinHeat(gymId, start, end) : null;
    const salesP = visibility.memberships
      ? Promise.all([analyticsRepository.salesPerDay(gymId, start, end), analyticsRepository.salesPerPlan(gymId, start, end)])
      : null;
    const renewalP = visibility.memberships
      ? analyticsRepository.brandGymIds(gymId).then((brandIds): Promise<[RenewalCounts, NewReturningRow[]]> =>
          Promise.all([
            analyticsRepository.renewalCounts(gymId, brandIds, start, end, now, RENEWAL_WINDOW_DAYS),
            analyticsRepository.newVsReturningPerDay(gymId, brandIds, start, end),
          ]),
        )
      : null;
    const incomeP = visibility.netIncome
      ? paymentClient.getGymMembershipIncome(gymId, start, end).catch((e: any) => {
          logger.error({ err: e?.message, gymId }, 'analytics: net income unavailable');
          return null;
        })
      : null;

    const [heat, sales, renewalRaw, income] = await Promise.all([heatmapP, salesP, renewalP, incomeP]);

    let heatmap: GymAnalytics['heatmap'] = null;
    if (heat) {
      const matrix = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
      let peak: { weekday: number; hour: number; count: number } | null = null;
      let total = 0;
      for (const c of heat) {
        if (c.weekday < 1 || c.weekday > 7 || c.hour < 0 || c.hour > 23) continue;
        matrix[c.weekday - 1][c.hour] += c.count;
        total += c.count;
      }
      const byHour = new Array<number>(24).fill(0);
      const byWeekday = new Array<number>(7).fill(0);
      for (let w = 0; w < 7; w++) {
        for (let h = 0; h < 24; h++) {
          const n = matrix[w][h];
          byHour[h] += n;
          byWeekday[w] += n;
          // Giá trị lớn nhất đầu tiên theo thứ tự Thứ Hai trước, giờ tăng dần: xác định khi hòa.
          if (n > 0 && (!peak || n > peak.count)) peak = { weekday: w + 1, hour: h, count: n };
        }
      }
      heatmap = { total, matrix, byHour, byWeekday, peak };
    }

    let salesOut: GymAnalytics['sales'] = null;
    if (sales) {
      const [perDay, perPlan] = sales;
      const byDate = new Map(perDay.map((r) => [r.date, r]));
      const daily = dates.map((date) => ({ date, count: byDate.get(date)?.count ?? 0, gross: byDate.get(date)?.gross ?? 0 }));
      salesOut = {
        statusesCounted: [...PAID_MEMBERSHIP_STATUSES],
        dateBasis: 'PURCHASE_DATE',
        total: { count: daily.reduce((s, d) => s + d.count, 0), gross: daily.reduce((s, d) => s + d.gross, 0) },
        daily,
        byPlan: perPlan,
      };
    }

    let renewal: GymAnalytics['renewal'] = null;
    if (renewalRaw) {
      const [c, nvr] = renewalRaw;
      const byDate = new Map(nvr.map((r) => [r.date, r]));
      const daily = dates.map((date) => ({ date, new: byDate.get(date)?.newCount ?? 0, returning: byDate.get(date)?.returningCount ?? 0 }));
      const settledNotRenewed = c.matured - c.maturedRenewed;
      renewal = {
        windowDays: RENEWAL_WINDOW_DAYS,
        scope: 'BRAND',
        ended: c.ended,
        renewed: c.renewed,
        renewedSameBranch: c.renewedSameBranch,
        settled: c.matured,
        settledRenewed: c.maturedRenewed,
        open: c.ended - c.renewed - settledNotRenewed,
        rate: ratio(c.renewed, c.ended),
        settledRate: ratio(c.maturedRenewed, c.matured),
        newVsReturning: {
          newMembers: daily.reduce((s, d) => s + d.new, 0),
          returningMembers: daily.reduce((s, d) => s + d.returning, 0),
          daily,
        },
      };
    }

    let netIncome: GymAnalytics['netIncome'] = null;
    if (visibility.netIncome) {
      if (!income) {
        unavailable.push('netIncome');
      } else {
        const byDate = new Map(income.daily.map((d) => [d.date, d]));
        const zero = { sales: 0, grossPrice: 0, gymShare: 0, feeAtSale: 0, referralCommission: 0, adjustments: 0, net: 0 };
        netIncome = {
          source: 'PAYMENT_LEDGER',
          walletFound: income.walletFound,
          dateBasis: 'LEDGER_ENTRY_DATE',
          totals: income.totals,
          daily: dates.map((date) => ({ date, ...(byDate.get(date) ?? zero) })),
        };
      }
    }

    return { gymId, timeZone: APP_TIME_ZONE, from: range.from, to: range.to, today: localDateOf(now), heatmap, sales: salesOut, renewal, netIncome, unavailable };
  },
};
