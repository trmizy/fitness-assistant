/**
 * Các hàm xử lý ngày port NGUYÊN VĂN từ web để hai app đọc cùng giá trị từ API theo cùng một cách. Trông đơn giản
 * nhưng không phải vậy: `WorkoutSchedule.date` và các bản ghi InBody mang một *nhãn* Y-M-D chứ không phải một thời
 * điểm, và đọc bằng `new Date(...)` thường sẽ lệch nhãn đi một ngày với người ở phía đông/tây UTC. Web đã gặp lỗi
 * này (xem comment trong `pages/client/schedule-lock.utils.ts`); file này có để mobile không phải học lại
 * ở từng màn.
 */

/** `Date` -> chuỗi `YYYY-MM-DD` mà API mong đợi cho tham số query chỉ có ngày. Cố ý dùng các trường theo giờ
 * máy: nơi gọi muốn nói "hôm nay ở chỗ người dùng", không phải "hôm nay theo UTC". */
export function toDateInputValue(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Dựng lại giá trị chỉ-có-ngày của API thành 00:00 GIỜ MÁY, để tính toán lịch và sắp xếp. Đọc thẳng các chữ
 * số Y-M-D từ chuỗi thay vì để `new Date` áp múi giờ lên thứ vốn không phải một thời điểm. */
export function parseApiDateOnly(value: string | Date): Date {
  if (typeof value === "string") {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
    if (match) {
      return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    }
  }

  const parsed = new Date(value);
  return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
}

/** "Th 4, 17/09": nhãn lịch ngắn dùng ở dashboard và màn tập luyện. */
export function formatScheduleDate(value: string | Date): string {
  return parseApiDateOnly(value).toLocaleDateString("vi-VN", {
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
  });
}

/**
 * Khoá sắp xếp `YYYY-MM-DD` ổn định cho một bản ghi InBody. Thứ tự ưu tiên: `dateOnly` -> `date` -> `createdAt`.
 * Nhập tay và OCR đều có thể ra `DD/MM/YYYY` lẫn `DD-MM-YYYY` ngoài thực tế nên cả hai được chuẩn hoá ở đây.
 * Ngày thiếu/không đọc được trả `9999-12-31` để rơi xuống CUỐI thay vì giả làm lần đo mới nhất.
 */
export function inBodyDateKey(record: any): string {
  const raw = record?.dateOnly ?? record?.date ?? record?.createdAt;
  const s = raw ? String(raw) : "";
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (iso) return iso[1];
  const dmy = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(s);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  const dmy2 = /^(\d{2})-(\d{2})-(\d{4})/.exec(s);
  if (dmy2) return `${dmy2[3]}-${dmy2[2]}-${dmy2[1]}`;
  return "9999-12-31";
}

/** Mới nhất trước, khớp dashboard web: khoá ngày giảm dần, `createdAt` phân định khi bằng nhau. */
export function sortInBodyNewestFirst<T>(records: T[]): T[] {
  return [...records].sort((a: any, b: any) => {
    const cmp = inBodyDateKey(b).localeCompare(inBodyDateKey(a));
    if (cmp !== 0) return cmp;
    return Date.parse(String(b?.createdAt ?? 0)) - Date.parse(String(a?.createdAt ?? 0));
  });
}

/** Đầu tuần (thứ Hai) của tuần chứa `date`, lúc 00:00 giờ máy. */
export function startOfWeek(date: Date): Date {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  // getDay(): 0 = Chủ nhật. Tuần của người Việt bắt đầu từ thứ Hai nên Chủ nhật là ngày 7, không phải ngày 0.
  const weekdayFromMonday = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - weekdayFromMonday);
  return d;
}

export function addDays(date: Date, days: number): Date {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  d.setDate(d.getDate() + days);
  return d;
}

/** "Chào buổi sáng" / "Chào buổi chiều" / "Chào buổi tối": dòng chào ở dashboard. */
export function greetingForHour(hour: number): string {
  // Phát hiện trên máy thật lúc 00:42: qua nửa đêm người ta vẫn nói "tối" chứ không phải "sáng".
  if (hour < 4) return "Chào buổi tối,";
  if (hour < 11) return "Chào buổi sáng,";
  if (hour < 18) return "Chào buổi chiều,";
  return "Chào buổi tối,";
}
