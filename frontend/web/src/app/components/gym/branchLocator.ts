/* Lucian UX/UI Prompt #262 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#262 */
/**
 * Phần THUẦN (không React, không đồng hồ ẩn) của bộ định vị chi nhánh trên chi tiết gym: huy hiệu mở/đóng của TỪNG chi nhánh,
 * khoảng cách và link chỉ đường. Chạy được bằng `npx tsx --test`.
 *
 * Giờ hiểu theo giờ Việt Nam (tái dùng `vietnamClock`/`normalizeHours` của utils/gymHours). Khác `openNowStatus` ở chỗ biết ca
 * QUA ĐÊM (đóng cửa nhỏ hơn giờ mở, vd. 18:00 → 02:00) — `openNowStatus` đang phục vụ khối "Giờ mở cửa" nên không sửa ở đây.
 */
import type { WeekDay } from "../../types";
import { WEEK_ORDER, WEEKDAY_LABEL_VI, formatMinutes, normalizeHours, vietnamClock, type PublicHoursDay } from "../../utils/gymHours";

export type BranchBadge = { state: "open" | "closed"; label: string };

/** Chỉ số thứ trong tuần (Thứ 2 = 0). */
function dayIdx(d: WeekDay): number {
  return WEEK_ORDER.indexOf(d);
}

/**
 * Huy hiệu mở/đóng của một chi nhánh lúc `now`.
 * - tạm đóng (isTemporarilyClosed, hoặc isOpen === false) → "Tạm đóng cửa" (không đoán thêm từ giờ làm việc)
 * - có giờ làm việc → "Đang mở · đến HH:mm" / "Đang mở · 24 giờ" / "Đã đóng · mở lại HH:mm [ngày mai|Thứ N]"
 * - không có dữ liệu → null (ẩn huy hiệu, không khẳng định mở hay đóng)
 */
export function branchBadge(opts: {
  hours?: unknown;
  isTemporarilyClosed?: boolean;
  isOpen?: boolean;
  now?: Date;
}): BranchBadge | null {
  if (opts.isTemporarilyClosed === true || opts.isOpen === false) return { state: "closed", label: "Tạm đóng cửa" };
  const hours = normalizeHours(opts.hours);
  if (hours.length === 0) return null;
  const { day, minute } = vietnamClock(opts.now ?? new Date());
  const i = dayIdx(day);
  const today = hours[i];
  const yesterday = hours[(i + 6) % 7];

  // Ca qua đêm của hôm qua còn kéo sang sáng nay.
  if (yesterday.type === "OPEN" && yesterday.openMinute != null && yesterday.closeMinute != null && yesterday.closeMinute < yesterday.openMinute && minute < yesterday.closeMinute) {
    return { state: "open", label: `Đang mở · đến ${formatMinutes(yesterday.closeMinute)}` };
  }
  if (today.type === "ALL_DAY") return { state: "open", label: "Đang mở · 24 giờ" };
  if (today.type === "OPEN" && today.openMinute != null && today.closeMinute != null) {
    const { openMinute: o, closeMinute: c } = today;
    const overnight = c < o;
    if ((!overnight && minute >= o && minute < c) || (overnight && minute >= o)) {
      return { state: "open", label: `Đang mở · đến ${formatMinutes(c)}` };
    }
  }
  const next = nextOpen(hours, i, minute);
  if (!next) return { state: "closed", label: "Đã đóng" };
  const when = next.dayOffset === 0 ? "" : next.dayOffset === 1 ? " ngày mai" : ` ${WEEKDAY_LABEL_VI[next.day]}`;
  return { state: "closed", label: `Đã đóng · mở lại ${formatMinutes(next.at)}${when}` };
}

function nextOpen(hours: PublicHoursDay[], fromIdx: number, minute: number): { dayOffset: number; day: WeekDay; at: number } | null {
  for (let off = 0; off <= 7; off++) {
    const d = hours[(fromIdx + off) % 7];
    if (d.type === "ALL_DAY" && off > 0) return { dayOffset: off, day: d.day, at: 0 };
    if (d.type === "OPEN" && d.openMinute != null && (off > 0 || d.openMinute > minute)) {
      return { dayOffset: off, day: d.day, at: d.openMinute };
    }
  }
  return null;
}

/** Khoảng cách đường chim bay (km) giữa hai toạ độ. */
export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** "1,2 km" (dấu phẩy thập phân kiểu Việt Nam); dưới 0,1 km → "<0,1 km"; từ 100 km trở lên bỏ phần lẻ. */
export function formatDistanceKm(km: number): string {
  if (!Number.isFinite(km) || km < 0) return "";
  if (km < 0.1) return "<0,1 km";
  if (km >= 100) return `${Math.round(km)} km`;
  return `${km.toFixed(1).replace(".", ",")} km`;
}

/** Cùng mẫu URL với nút "Chỉ đường" ở đầu mục bản đồ. */
export function directionsUrl(lat: number, lng: number): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;
}
