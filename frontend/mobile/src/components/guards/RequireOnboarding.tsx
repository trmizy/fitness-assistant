import type { ReactNode } from "react";
import { ActivityIndicator, View } from "react-native";
import { Redirect, usePathname } from "expo-router";
import { useQuery } from "@tanstack/react-query";

import { useApp } from "../../context/AppContext";
import { profileService } from "../../services/api";
import { ONBOARDING_PATH } from "../../config/landing";
import { useWorkspaceAccent } from "../../theme/workspace";

/**
 * Đưa client chưa hoàn tất wizard onboarding vào wizard đó. Port từ RequireOnboarding của web, gồm cả hai
 * lối thoát cố ý của nó:
 *
 *  - **Chỉ chặn vai trò client.** Workspace PT/chủ gym/admin có chuyện hồ sơ riêng và không bị đụng tới ở đây.
 *  - **Lấy profile LỖI không phải bằng chứng onboarding chưa xong.** Web gặp chuyện này khi gateway rate limit:
 *    profile trên backend đã hoàn tất nhưng một lỗi thoáng qua đẩy người dùng ngược về wizard. Onboarding chỉ là
 *    cổng UX chứ không phải ranh giới phân quyền, nên fail OPEN và để lệnh gọi API của từng màn tự hiện lỗi thật.
 *
 * Chính route onboarding được miễn, nếu không redirect sẽ lặp.
 *
 * Fail open phải GIỮ ĐƯỢC. React Query đưa query chưa có dữ liệu về "pending" mỗi lần refetch, nên chỉ chặn theo
 * `isLoading` thì cả workspace lại bị gỡ xuống ở mỗi vòng retry: khi server đã lưu không với tới, app hiện màn
 * trống ~45 giây, dashboard một thoáng (mount của nó refetch profile), rồi lại trống, mãi mãi, không vào được
 * Cài đặt hay đăng xuất (máy thật, 6/10). Chỉ cần fetch lỗi một lần (`errorUpdateCount`), các màn giữ nguyên
 * trong khi các lần thử sau chạy ngầm. Bản thân cổng chỉ thử một lần (không retry): nó chỉ làm chậm lần vẽ đầu,
 * và một lần hụt thoáng qua chính là trường hợp cần fail open.
 */
export function RequireOnboarding({ children }: { children: ReactNode }) {
  const { role, isAuthenticated, user } = useApp();
  const pathname = usePathname();

  const profileQuery = useQuery({
    queryKey: ["profile", user?.id],
    queryFn: () => profileService.getProfile().then((res: any) => res.profile),
    enabled: isAuthenticated && role === "client" && !!user?.id,
    staleTime: 60_000,
    retry: false,
  });
  const accent = useWorkspaceAccent();

  if (!isAuthenticated || role !== "client") return <>{children}</>;
  if (pathname.startsWith(ONBOARDING_PATH)) return <>{children}</>;

  // "Đã từng lỗi và vẫn chưa có dữ liệu"; khi profile về được thì phép kiểm tra thường bên dưới lại tiếp quản.
  const failedWithNothing = profileQuery.errorUpdateCount > 0 && profileQuery.data === undefined;
  if (profileQuery.isError || failedWithNothing) return <>{children}</>;
  // Giữ các màn lại trong lúc lần lấy profile đầu tiên đang chạy, nếu không người dùng thấy chớp nội dung
  // dashboard hoặc chớp chính cú redirect. Dùng spinner thay vì màn trống: mạng chậm có thể kéo dài vài giây,
  // và màn trống trông như app bị treo.
  if (profileQuery.isLoading) {
    return (
      <View className="flex-1 items-center justify-center bg-background">
        <ActivityIndicator color={accent.primary} />
      </View>
    );
  }

  const profile = profileQuery.data;
  const needsOnboarding = !profile || profile.hasCompletedOnboarding !== true;
  if (needsOnboarding) return <Redirect href={ONBOARDING_PATH} />;

  return <>{children}</>;
}
