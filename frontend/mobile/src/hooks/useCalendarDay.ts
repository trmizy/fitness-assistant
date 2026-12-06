import { useCallback, useEffect, useState } from "react";
import { AppState } from "react-native";
import { useFocusEffect } from "expo-router";

import { toDateInputValue } from "../utils/date";

/**
 * "Bây giờ", được đọc lại mỗi khi màn hình hiện lại, app quay về foreground, hoặc qua nửa đêm.
 *
 * Màn của một tab giữ mount suốt vòng đời process của app, thường nhiều ngày. Đọc ngày một lần lúc mount
 * (`useMemo(() => new Date(), [])`) khiến Trang chủ hiện lượng calo của hôm qua dưới nhãn "hôm nay" sau nửa
 * đêm cho tới khi app bị tắt (máy thật, 8/10).
 *
 * `dayKey` (YYYY-MM-DD theo giờ máy) chỉ đổi khi sang ngày mới, nên dùng nó làm key cho memo và query;
 * `now` dùng cho thứ phụ thuộc giờ (lời chào).
 */
export function useCalendarDay(): { now: Date; dayKey: string } {
  const [now, setNow] = useState(() => new Date());
  const sync = useCallback(() => setNow(new Date()), []);

  useFocusEffect(sync);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") sync();
    });
    return () => sub.remove();
  }, [sync]);

  // Hai cơ chế trên đều không chạy với người chỉ đang nhìn màn hình đúng lúc đồng hồ qua 00:00 (máy thật,
  // 9/10: calo vẫn là của hôm qua cho tới khi rời tab rồi mở lại), nên ngày cũng tự chuyển, một giây
  // sau khi sang ngày mới.
  const dayKey = toDateInputValue(now);
  useEffect(() => {
    const today = new Date();
    const nextDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, 0, 0, 1);
    const timer = setTimeout(sync, Math.max(1000, nextDay.getTime() - today.getTime()));
    return () => clearTimeout(timer);
  }, [dayKey, sync]);

  return { now, dayKey };
}
