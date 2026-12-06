/**
 * "Ngày địa phương" của chi nhánh cho PT check-in (Phase 2, D70 Q18).
 *
 * Một múi giờ cho cả hệ thống: Asia/Ho_Chi_Minh (cùng tên hằng và giá trị với APP_SCHEDULE_TIME_ZONE của
 * fitness-service). Việt Nam không có giờ mùa hè nên độ lệch cố định +07:00. Ngày D là ngày lịch, theo múi giờ đó, của
 * thời điểm SERVER nhận lượt quét — không bao giờ theo đồng hồ thiết bị, không bao giờ theo `TZ` của process (TZ của
 * production không rõ, audit I.1): ngày được đọc qua Intl.DateTimeFormat với timeZone tường minh, và cửa sổ được dựng
 * từ literal "+07:00" tường minh, nên kết quả giống hệt dù `process.env.TZ` là gì.
 *
 * Cửa sổ [start, end) được trả dưới dạng thời điểm UTC; user-service chỉ so sánh thời điểm, nên chỉ hàm này làm số học
 * múi giờ.
 */
export const APP_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const OFFSET = '+07:00';
const DAY_MS = 24 * 60 * 60 * 1000;

const dateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: APP_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export interface LocalDayWindow {
  /** 'YYYY-MM-DD' - the local calendar day. */
  localDate: string;
  /** D 00:00 +07:00 dưới dạng thời điểm (tính cả đầu). */
  start: Date;
  /** (D+1) 00:00 +07:00 dưới dạng thời điểm (không tính). */
  end: Date;
}

/** 'YYYY-MM-DD' của `instant` theo Asia/Ho_Chi_Minh. */
export function localDateOf(instant: Date): string {
  if (Number.isNaN(instant.getTime())) throw new RangeError('Invalid instant');
  const parts = dateFormatter.formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Cửa sổ của ngày địa phương `localDate` ('YYYY-MM-DD') dưới dạng thời điểm UTC. */
export function windowOfLocalDate(localDate: string): { start: Date; end: Date } {
  const start = new Date(`${localDate}T00:00:00.000${OFFSET}`);
  if (Number.isNaN(start.getTime())) throw new RangeError(`Invalid local date: ${localDate}`);
  return { start, end: new Date(start.getTime() + DAY_MS) };
}

/** Ngày địa phương chứa `instant` (thời điểm server nhận) và cửa sổ [start, end) của nó. */
export function localDayWindow(instant: Date = new Date()): LocalDayWindow {
  const localDate = localDateOf(instant);
  return { localDate, ...windowOfLocalDate(localDate) };
}
