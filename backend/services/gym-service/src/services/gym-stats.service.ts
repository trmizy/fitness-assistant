import { gymService } from './gym.service';
import { checkinRepository } from '../repositories/checkin.repository';
import { membershipRepository } from '../repositories/membership.repository';
import { APP_TIME_ZONE, localDateOf, windowOfLocalDate } from '../utils/local-day';

/**
 * Endpoint KPI của dashboard chủ gym: GET /owner/gyms/:gymId/stats?from=YYYY-MM-DD&to=YYYY-MM-DD.
 *
 * Mọi thứ do database đếm (không nạp danh sách dòng nào), và ngày check-in là ngày LỊCH Việt Nam (Asia/Ho_Chi_Minh, cố
 * định +07:00) — cùng ranh giới ngày mà check-in của lễ tân và PT dùng — không bao giờ theo múi giờ của server hay
 * trình duyệt. `from`/`to` là ngày địa phương và CẢ HAI đều tính (inclusive).
 */

export const STATS_DEFAULT_DAYS = 7;
/** Khoảng dài nhất một lần gọi được xin (số ngày, inclusive). Giữ GROUP BY và chuỗi điền số 0 có giới hạn. */
export const STATS_MAX_DAYS = 92;
/** Membership đang chạy được tính là "sắp hết hạn" khi nó kết thúc trong chừng này ngày kể từ bây giờ. */
export const EXPIRING_SOON_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function badRequest(message: string, code: string) {
  return Object.assign(new Error(message), { status: 400, code });
}

/** Parse 'YYYY-MM-DD' và từ chối ngày không thể có (2026-02-31) bằng cách đi vòng qua lịch Việt Nam. */
function parseLocalDate(raw: string, name: string): string {
  if (!DATE_RE.test(raw)) throw badRequest(`${name} phải có dạng YYYY-MM-DD`, 'INVALID_QUERY');
  let start: Date;
  try {
    start = windowOfLocalDate(raw).start;
  } catch {
    throw badRequest(`${name} không phải ngày hợp lệ`, 'INVALID_QUERY');
  }
  if (localDateOf(start) !== raw) throw badRequest(`${name} không phải ngày hợp lệ`, 'INVALID_QUERY');
  return raw;
}

export function shiftLocalDate(localDate: string, days: number): string {
  return localDateOf(new Date(windowOfLocalDate(localDate).start.getTime() + days * DAY_MS));
}

function daysBetweenInclusive(from: string, to: string): number {
  return Math.round((windowOfLocalDate(to).start.getTime() - windowOfLocalDate(from).start.getTime()) / DAY_MS) + 1;
}

/** Mặc định: không có biên nào = 7 ngày địa phương gần nhất kết thúc hôm nay; chỉ có `to` = 7 ngày kết thúc ở đó; chỉ có `from` = từ đó tới hôm nay. */
export function resolveStatsRange(
  query: { from?: unknown; to?: unknown },
  now: Date = new Date(),
): { from: string; to: string; days: number } {
  const str = (v: unknown, name: string): string | undefined => {
    if (v === undefined || v === '') return undefined;
    if (typeof v !== 'string') throw badRequest(`${name} phải là một chuỗi ngày YYYY-MM-DD`, 'INVALID_QUERY');
    return v;
  };
  const rawFrom = str(query.from, 'from');
  const rawTo = str(query.to, 'to');
  const today = localDateOf(now);
  const to = rawTo ? parseLocalDate(rawTo, 'to') : today;
  const from = rawFrom ? parseLocalDate(rawFrom, 'from') : shiftLocalDate(to, -(STATS_DEFAULT_DAYS - 1));
  const days = daysBetweenInclusive(from, to);
  if (days < 1) throw badRequest('from phải nhỏ hơn hoặc bằng to', 'INVALID_RANGE');
  if (days > STATS_MAX_DAYS) {
    throw badRequest(`Khoảng thời gian tối đa ${STATS_MAX_DAYS} ngày (đang yêu cầu ${days} ngày)`, 'RANGE_TOO_LARGE');
  }
  return { from, to, days };
}

export interface GymStats {
  gymId: string;
  timeZone: string;
  from: string;
  to: string;
  today: string;
  /** null khi vai trò người gọi không được đọc check-in (checkin.list). */
  checkins: { today: number; total: number; daily: { date: string; count: number }[] } | null;
  /** null khi vai trò người gọi không được đọc membership (membership.full / membership.sales). */
  memberships: {
    active: number;
    expiringSoon: number;
    expiringSoonDays: number;
    byStatus: Record<string, number>;
  } | null;
}

export const gymStatsService = {
  /**
   * `ownerId` là PARTNER principal (principalId(req)); getOwnedGym chứng minh chi nhánh thuộc partner đó (404 không
   * biết / 403 của người khác) — requirePermission(gymParam) của route đã kiểm phạm vi nhân viên. `visibility` do
   * controller quyết định từ quyền của người gọi, để một vai trò không bao giờ nhận số liệu mà nó không đọc được qua
   * các endpoint lân cận.
   */
  async getStats(
    gymId: string,
    ownerId: string,
    query: { from?: unknown; to?: unknown },
    visibility: { checkins: boolean; memberships: boolean },
    now: Date = new Date(),
  ): Promise<GymStats> {
    await gymService.getOwnedGym(gymId, ownerId);
    const range = resolveStatsRange(query, now);
    const today = localDateOf(now);

    const rangeStart = windowOfLocalDate(range.from).start;
    const rangeEnd = windowOfLocalDate(range.to).end;
    // "Hôm nay" luôn được trả lời, kể cả khi khoảng được xin không chứa nó.
    const todayWindow = windowOfLocalDate(today);

    let checkins: GymStats['checkins'] = null;
    if (visibility.checkins) {
      const todayInRange = range.from <= today && today <= range.to;
      const [perDay, todayPerDay] = await Promise.all([
        checkinRepository.countPerLocalDay(gymId, rangeStart, rangeEnd),
        todayInRange ? Promise.resolve(null) : checkinRepository.countPerLocalDay(gymId, todayWindow.start, todayWindow.end),
      ]);
      const daily: { date: string; count: number }[] = [];
      let total = 0;
      for (let i = 0; i < range.days; i++) {
        const date = shiftLocalDate(range.from, i);
        const count = perDay.get(date) ?? 0;
        total += count;
        daily.push({ date, count });
      }
      checkins = { today: (todayPerDay ?? perDay).get(today) ?? 0, total, daily };
    }

    let memberships: GymStats['memberships'] = null;
    if (visibility.memberships) {
      const stats = await membershipRepository.statsForGym(gymId, now, new Date(now.getTime() + EXPIRING_SOON_DAYS * DAY_MS));
      memberships = { ...stats, expiringSoonDays: EXPIRING_SOON_DAYS };
    }

    return { gymId, timeZone: APP_TIME_ZONE, from: range.from, to: range.to, today, checkins, memberships };
  },
};
