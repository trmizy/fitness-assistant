import { useEffect, type ReactNode } from "react";
import { Text, View } from "react-native";
import { Redirect, router, usePathname } from "expo-router";

import { useApp, type UserRole } from "../../context/AppContext";
import { ROLE_HOME } from "../../config/landing";
import { clearReturnPath, resolveReturnPath } from "../../config/returnPath";
import { Button } from "../ui";

/**
 * Guard vai trò cấp workspace: bọc toàn bộ cây route của một vai trò, nên khi sai vai trò thì tab bar
 * của workspace đó và mọi màn bên trong đều không được render.
 *
 * Giống web, đây chỉ là guard cho trải nghiệm (UX), KHÔNG phải ranh giới bảo mật: chỉ RBAC của backend mới
 * quyết định tài khoản chạm được dữ liệu nào. Nó chỉ ngăn client *nhìn thấy* workspace PT khi mở deep link;
 * tự nó không bảo vệ gì.
 *
 * Việc khôi phục phiên xong trước khi bất cứ thứ gì dưới AppProvider render (xem services/session.ts), nên
 * lúc guard chạy, `isAuthenticated: false` là kết quả đã chốt chứ không phải đang tải; không có trạng thái
 * "đang tải vai trò" cần xử lý.
 */
export function RequireRole({
  allow,
  children,
}: {
  allow: UserRole[];
  children: ReactNode;
}) {
  const { role, isAuthenticated } = useApp();
  const pathname = usePathname();

  // Guard ở trạng thái đã đăng nhập nghĩa là link cold start đã nhớ đã được phục vụ (hoặc không dành cho
  // tài khoản này); xoá nó để không bao giờ chuyển sang lần đăng nhập khác (N17M-08, xem config/returnPath).
  useEffect(() => {
    if (isAuthenticated) clearReturnPath();
  }, [isAuthenticated]);

  // Mang theo nơi họ định tới, để phiên rớt giữa chừng (vd màn kết quả thanh toán) quay lại đúng đó sau khi
  // đăng nhập lại thay vì rơi vào dashboard.
  //
  // Khi cold start, `pathname` lúc render đầu vẫn là "/" mặc định của expo-router, nên link đã mở app
  // (do +native-intent nhớ) được dùng thay thế.
  if (!isAuthenticated) {
    const from = resolveReturnPath(pathname);
    return <Redirect href={from ? { pathname: "/login", params: { from } } : "/login"} />;
  }

  if (!allow.includes(role)) {
    return (
      <View className="flex-1 items-center justify-center bg-background p-6">
        <View className="w-full max-w-md rounded-2xl border border-warning/20 bg-warning/5 p-6">
          <Text className="mb-2 text-center font-display text-lg text-warning">
            403 — Không có quyền truy cập
          </Text>
          <Text className="text-center text-sm font-body text-muted-foreground">
            Tài khoản của bạn không có quyền xem trang này.
          </Text>

          {/*
            Web để mặc đây là ngõ cụt vì luôn có thanh địa chỉ hoặc nút back. Trên app, phím back quay về màn
            nằm dưới route này, và khi route bị chặn là đáy stack (vd vào bằng deep link) thì back thoát app.
            Vì vậy lối ra được làm tường minh bằng nút này.
          */}
          <Button className="mt-5" variant="secondary" full onPress={() => router.replace(ROLE_HOME[role])}>
            Về trang chủ của bạn
          </Button>
        </View>
      </View>
    );
  }

  return <>{children}</>;
}
