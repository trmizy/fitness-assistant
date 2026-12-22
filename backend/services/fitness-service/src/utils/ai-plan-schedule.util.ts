/**
 * Logic thuần (không Prisma/Express) sinh các ngày lịch cho một plan AI được lưu vào lịch tập.
 *
 * Hợp đồng (QA 2026-12-22: "12 buổi" nhưng chỉ tạo/hiện 11, và có buổi nằm trước ngày bắt đầu):
 *  - KHÔNG BAO GIỜ có buổi nào trước `startDate`.
 *  - Số buổi tạo ra == `repeatWeeks * số-ngày-tập-mỗi-tuần`, kể cả khi một ngày đã bị chiếm (đã có buổi tập
 *    hoàn thành/đang giữ ở ngày đó — @@unique([userId, date]) trước đây khiến createMany(skipDuplicates) lặng lẽ
 *    bỏ buổi): buổi bị trùng được DỜI sang cùng thứ của tuần kế tiếp (hoặc ngày kế tiếp với lịch liên tiếp)
 *    thay vì biến mất.
 *  - Quy ước ngày lưu: nhãn ngày UTC-midnight (xem doc của nextDateForWeekday trong workout.service.ts).
 *  - Day i luôn gắn với selectedWeekdays[i] (nhãn thứ trong bản xem trước của AI Coach phụ thuộc vào đây).
 */

export type AiPlanScheduleEntry = {
  date: Date;
  /** Chỉ số (0-based) của ngày tập trong chương trình (Day 1 = 0). */
  dayIndex: number;
  /** Tuần (0-based) mà buổi này thuộc về theo ý định ban đầu (trước khi bị dời do trùng ngày). */
  weekIndex: number;
  /** Thứ trong tuần theo getUTCDay (0 = Chủ nhật). Chỉ có với lịch theo thứ. */
  weekday?: number;
};

const DAY_MS = 86_400_000;
const MAX_SHIFT_STEPS = 520;

function dateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addUtcDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

/** Gán ngày cho mỗi buổi, tránh `occupied`; mỗi lần trùng dời `stepDays` ngày. Ghi nhận ngày đã dùng vào `occupied`. */
function placeAvoiding(candidate: Date, startMs: number, stepDays: number, occupied: Set<string>): Date {
  let date = candidate;
  let steps = 0;
  while (occupied.has(dateKey(date))) {
    date = addUtcDays(date, stepDays);
    steps += 1;
    if (steps > MAX_SHIFT_STEPS) {
      throw { status: 409, message: "Không tìm được ngày trống để xếp đủ các buổi tập vào lịch." };
    }
  }
  if (date.getTime() < startMs) {
    // Không thể xảy ra (chỉ dời về phía sau) — chốt chặn cứng cho hợp đồng "không bao giờ trước ngày bắt đầu".
    throw { status: 500, message: "Lịch tập bị xếp trước ngày bắt đầu." };
  }
  occupied.add(dateKey(date));
  return date;
}

/** Lịch theo các thứ đã chọn: tuần w, ngày i -> lần xuất hiện đầu tiên của selectedWeekdays[i] từ startDate, +7w ngày. */
export function buildWeekdayScheduleEntries(input: {
  startDate: Date;
  selectedWeekdays: number[];
  /** Số ngày tập của chương trình (Day 1..N). Nếu ít hơn số thứ đã chọn thì xoay vòng để vẫn đủ số buổi đã hứa. */
  dayCount: number;
  repeatWeeks: number;
  /** Các ngày (YYYY-MM-DD) đã có lịch của người dùng — buổi mới sẽ tránh chúng. */
  occupiedDates?: Iterable<string>;
}): AiPlanScheduleEntry[] {
  const { startDate, selectedWeekdays, dayCount, repeatWeeks } = input;
  if (dayCount <= 0 || selectedWeekdays.length === 0 || repeatWeeks <= 0) return [];
  const occupied = new Set<string>(input.occupiedDates ?? []);
  const startMs = startDate.getTime();
  const entries: AiPlanScheduleEntry[] = [];
  for (let weekIndex = 0; weekIndex < repeatWeeks; weekIndex += 1) {
    for (const [index, weekday] of selectedWeekdays.entries()) {
      const daysAhead = (weekday - startDate.getUTCDay() + 7) % 7;
      const candidate = addUtcDays(startDate, daysAhead + weekIndex * 7);
      const date = placeAvoiding(candidate, startMs, 7, occupied);
      entries.push({ date, dayIndex: index % dayCount, weekIndex, weekday });
    }
  }
  return entries.sort((a, b) => a.date.getTime() - b.date.getTime());
}

/** Lịch liên tiếp (không chọn thứ): tuần w, ngày i -> startDate + 7w + i ngày; trùng thì dời sang ngày kế tiếp. */
export function buildSequentialScheduleEntries(input: {
  startDate: Date;
  dayCount: number;
  repeatWeeks: number;
  occupiedDates?: Iterable<string>;
}): AiPlanScheduleEntry[] {
  const { startDate, dayCount, repeatWeeks } = input;
  if (dayCount <= 0 || repeatWeeks <= 0) return [];
  const occupied = new Set<string>(input.occupiedDates ?? []);
  const startMs = startDate.getTime();
  const entries: AiPlanScheduleEntry[] = [];
  for (let weekIndex = 0; weekIndex < repeatWeeks; weekIndex += 1) {
    for (let dayIndex = 0; dayIndex < dayCount; dayIndex += 1) {
      const candidate = addUtcDays(startDate, weekIndex * 7 + dayIndex);
      const date = placeAvoiding(candidate, startMs, 1, occupied);
      entries.push({ date, dayIndex, weekIndex });
    }
  }
  return entries.sort((a, b) => a.date.getTime() - b.date.getTime());
}
