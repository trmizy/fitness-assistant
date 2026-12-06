/**
 * Logic thuần, có tính múi giờ, cho quy tắc nghiệp vụ "các ngày đã lên lịch trong quá khứ bị khóa"
 * — không Prisma, không Express, không phụ thuộc npm nào ngoài Intl có sẵn của Node, nên unit test
 * trực tiếp được (kể cả với các múi giờ lệch âm và có DST) mà không cần database hay server.
 *
 * Ghi chú thiết kế về "ngày đã lên lịch" nghĩa là gì trong codebase này: một
 * WorkoutSchedule.date được ghi và đọc ở nơi khác (parseDateOnly / formatDateOnly trong
 * workout.service.ts, parseApiDateOnly trong WorkoutLogPage.tsx) như một NHÃN ngày lịch Y-M-D
 * thuần lưu ở UTC midnight — không bao giờ là một instant có gắn múi giờ thật. Diễn giải lại
 * nhãn đó qua một phép đổi múi giờ ở đây có nguy cơ làm lệch một ngày so với mọi nơi khác vốn
 * đọc nó như một nhãn trần. Nên module này giữ đúng quy ước đó cho phía *lịch*, và chỉ áp dụng
 * nhận thức múi giờ thật cho "hôm nay là ngày nào với người dùng ngay lúc này" — phía duy nhất
 * của phép so sánh mà một quy tắc nghiệp vụ về "hôm nay đã qua chưa" thật sự cần đúng theo từng
 * ngày lịch mà một người thật trải qua, không phải TZ môi trường của process server (container
 * fitness-service này chạy ở UTC, đã xác nhận trong lần điều tra này).
 */

/** Múi giờ duy nhất mà "hôm nay" của sản phẩm thị trường Việt Nam này được tính theo cho
 * việc lên lịch/khóa. Không phải tùy chọn theo từng người dùng — không có field nào như vậy
 * trong schema hiện tại (đã kiểm user-service, fitness-service, auth-service), và việc thêm
 * không được yêu cầu; nếu sản phẩm sau này cần múi giờ theo người dùng, đây là điểm gọi duy
 * nhất cần tham số hóa. */
export const APP_SCHEDULE_TIME_ZONE = "Asia/Ho_Chi_Minh";

/** YYYY-MM-DD như quan sát được ở `timeZone` cho instant đã cho. So sánh theo chữ
 * được (so sánh chuỗi `<`/`>` trên dạng này khớp thứ tự thời gian). */
export function calendarDateLabel(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instant);
}

/** Nhãn Y-M-D mà một WorkoutSchedule.date đã lưu đang biểu diễn — đọc như
 * UTC, khớp cách phần còn lại của codebase ghi/đọc nó (xem comment module ở trên).
 * Không bao giờ diễn giải lại qua một múi giờ khác; từ đầu nó chưa từng là một
 * instant bản địa hóa thật. */
export function scheduledDateLabel(scheduledDate: Date): string {
  return calendarDateLabel(scheduledDate, "UTC");
}

export type ScheduleLockComparison = "past" | "today" | "future";

/**
 * So sánh ngày lịch của một buổi với "hôm nay" ở `userTimeZone`.
 * Hàm thuần của ba đầu vào — không đồng hồ môi trường, không TZ môi trường — nên
 * caller (và test) kiểm soát hoàn toàn cả "bây giờ" lẫn múi giờ đang test.
 */
export function compareScheduleDate(
  scheduledDate: Date,
  now: Date,
  userTimeZone: string = APP_SCHEDULE_TIME_ZONE,
): ScheduleLockComparison {
  const scheduled = scheduledDateLabel(scheduledDate);
  const today = calendarDateLabel(now, userTimeZone);
  if (scheduled < today) return "past";
  if (scheduled > today) return "future";
  return "today";
}

/** Quy tắc nghiệp vụ: một ngày đã lên lịch đứng hoàn toàn TRƯỚC hoặc hoàn toàn SAU ngày lịch
 * hiện tại của người dùng thì bị khóa không cho log/hoàn thành — không sửa plan, không
 * tạo/sửa/xóa log, không bắt đầu/hoàn thành. Chỉ hôm nay mới sửa được. Ngày tương lai trước đây
 * bị để mở ("theo bất cứ quyền nào phần còn lại của hệ thống đã cấp"), cho phép một buổi
 * có ngày mai được bắt đầu/hoàn thành hôm nay — tạo ra mâu thuẫn quan sát được là một ngày
 * tương lai đồng thời hiện "100% / Hoàn thành" và một nút bắt đầu/sửa đang bật. Một buổi tập
 * thật không thể đã xảy ra vào một ngày chưa đến, nên dữ liệu hoàn thành cho ngày tương lai
 * không bao giờ đáng tin bất kể điều gì đã kích hoạt nó. */
export function isScheduleDateLocked(
  scheduledDate: Date,
  now: Date = new Date(),
  userTimeZone: string = APP_SCHEDULE_TIME_ZONE,
): boolean {
  const comparison = compareScheduleDate(scheduledDate, now, userTimeZone);
  return comparison === "past" || comparison === "future";
}

/** Ranh giới Thứ Hai-Chủ Nhật (gồm cả) của tuần lịch chứa `now`, như quan sát ở
 * `userTimeZone` — trả về các Date neo UTC-midnight so sánh trực tiếp được với
 * WorkoutSchedule.date (vốn mang cùng quy ước UTC-như-một-nhãn, xem comment module ở trên).
 * Đây là MỘT nơi duy nhất tính "buổi này thuộc tuần nào", dùng chung cho mọi thống kê
 * "tuần này" (số buổi tuần, volume tuần, v.v.) thay vì mỗi nơi gọi tự đoán quy tắc đầu tuần.
 * Tuần bắt đầu Thứ Hai, khớp thứ tự cột ngày của chính UI lịch (T2..T7,CN = Mon..Sat,Sun). */
export function currentWeekRange(
  now: Date = new Date(),
  userTimeZone: string = APP_SCHEDULE_TIME_ZONE,
): { start: Date; end: Date } {
  const todayAsSchedule = todayAsScheduleDate(now, userTimeZone);
  const isoDayOfWeek = todayAsSchedule.getUTCDay() === 0 ? 7 : todayAsSchedule.getUTCDay(); // Mon=1..Sun=7

  const start = new Date(todayAsSchedule);
  start.setUTCDate(start.getUTCDate() - (isoDayOfWeek - 1));

  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 6);

  return { start, end };
}

/** "Hôm nay" theo `userTimeZone`, dựng lại thành cùng quy ước nhãn neo UTC-midnight mà
 * `WorkoutSchedule.date` dùng — so sánh trực tiếp được với ngày của lịch và đi từng ngày
 * an toàn qua `setUTCDate` (streak, khoảng tuần) mà không bao giờ diễn giải lại nhãn qua
 * múi giờ lần thứ hai. */
export function todayAsScheduleDate(
  now: Date = new Date(),
  userTimeZone: string = APP_SCHEDULE_TIME_ZONE,
): Date {
  const label = calendarDateLabel(now, userTimeZone);
  const [y, m, d] = label.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

/** Nhãn chỉ-ngày mà một training cycle bắt đầu, theo cùng quy ước UTC-midnight-như-nhãn của
 * `WorkoutSchedule.date`. Một `startDate` tường minh đã là nhãn lịch ("2026-10-07", hoặc một instant
 * mà ngày UTC do caller chọn có chủ ý) và được giữ nguyên; nếu không có, cycle bắt đầu "hôm nay"
 * ở nơi người dùng đang ở — KHÔNG phải ngày UTC của đồng hồ server, vốn ở Việt Nam vẫn là hôm qua
 * tới 07:00 (một cycle bắt đầu lúc 02:02 ngày 07/10 từng được lưu là bắt đầu 06/10 — điện thoại
 * thật, 7/10). Trả null với `startDate` không parse được. */
export function cycleStartScheduleDate(
  startDate: string | undefined | null,
  now: Date = new Date(),
  userTimeZone: string = APP_SCHEDULE_TIME_ZONE,
): Date | null {
  if (!startDate) return todayAsScheduleDate(now, userTimeZone);
  const raw = new Date(startDate);
  if (Number.isNaN(raw.getTime())) return null;
  return new Date(Date.UTC(raw.getUTCFullYear(), raw.getUTCMonth(), raw.getUTCDate()));
}

/** Lỗi thật tìm ra qua báo cáo trực tiếp của người dùng: một lịch có ngày TƯƠNG LAI (vd
 * xem plan ngày mai và bấm "Bắt đầu tập") bị từ chối với "Không thể chỉnh sửa buổi tập của ngày đã
 * qua." — nghĩa đen "không thể sửa một buổi tập của ngày đã qua", điều sai với một ngày chưa
 * xảy ra. Hướng khóa vốn đã có sẵn (phép so sánh của chính isScheduleDateLocked đã phân biệt
 * quá khứ và tương lai) nhưng thông báo lỗi là một chuỗi hard-code duy nhất bất kể hướng nào
 * kích hoạt. `direction` cho phép caller (và frontend, qua body JSON lỗi) phản ứng đúng thay vì
 * đoán từ văn bản thông báo. */
export class ScheduleLockedError extends Error {
  status = 409;
  code = "SCHEDULE_DATE_LOCKED";
  direction: "past" | "future";
  constructor(direction: "past" | "future", message?: string) {
    super(
      message ??
        (direction === "past"
          ? "Không thể chỉnh sửa buổi tập của ngày đã qua."
          : "Chưa đến ngày tập này — chỉ có thể bắt đầu/chỉnh sửa vào đúng ngày."),
    );
    this.name = "ScheduleLockedError";
    this.direction = direction;
  }
}

/** Throw ScheduleLockedError nếu ngày bị khóa; không thì là no-op.
 * Điểm gọi duy nhất mà mọi endpoint ghi nên dùng, để quyết định "có bị khóa không" và dạng
 * lỗi của nó nằm đúng một nơi. */
export function assertScheduleDateEditable(
  scheduledDate: Date,
  now: Date = new Date(),
  userTimeZone: string = APP_SCHEDULE_TIME_ZONE,
): void {
  const comparison = compareScheduleDate(scheduledDate, now, userTimeZone);
  if (comparison === "past" || comparison === "future") {
    throw new ScheduleLockedError(comparison);
  }
}
