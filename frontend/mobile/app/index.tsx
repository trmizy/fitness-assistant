import { useEffect, useState } from "react";
import { Redirect } from "expo-router";

import { useApp } from "../src/context/AppContext";
import { ROLE_HOME } from "../src/config/landing";
import { Preferences } from "../src/services/storage";
import { INTRO_SEEN_KEY } from "./welcome";

/**
 * Redirect gốc. Không render gì ở "/"; route này chỉ để đưa người mở app tới đúng chỗ. Người đã đăng nhập
 * được quyết định đồng bộ: AppProvider đã khôi phục xong phiên trước khi bất cứ thứ gì bên dưới mount
 * (xem src/services/session.ts), nên `isAuthenticated` ở đây là kết quả đã chốt chứ không phải đang tải.
 *
 * Người chưa đăng nhập tốn một lần đọc storage để biết đã xem intro SH-02 trên bản cài này chưa. Lần đọc
 * cố ý không làm với người đã đăng nhập: họ không bao giờ thấy intro, và cold start vào dashboard vốn đã là
 * đường chậm nhất của app (PERFORMANCE_BASELINE.md).
 *
 * Route này thay cho màn debug của Phase 2.
 */
export default function RootRedirect() {
  const { isAuthenticated, role } = useApp();
  const [introSeen, setIntroSeen] = useState<boolean | null>(null);

  useEffect(() => {
    if (isAuthenticated) return;
    let active = true;
    void Preferences.get({ key: INTRO_SEEN_KEY }).then(({ value }) => {
      // Đọc lỗi trả null, khi đó hiện intro: hướng sai vô hại.
      if (active) setIntroSeen(value === "1");
    });
    return () => {
      active = false;
    };
  }, [isAuthenticated]);

  if (isAuthenticated) return <Redirect href={ROLE_HOME[role]} />;
  // Một khung nền của app trong lúc đọc cờ, thay vì hiện form đăng nhập rồi vài khắc sau bị intro thay thế.
  if (introSeen === null) return null;
  return <Redirect href={introSeen ? "/login" : "/welcome"} />;
}
