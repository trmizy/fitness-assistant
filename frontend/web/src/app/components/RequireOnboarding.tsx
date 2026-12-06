import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { useApp } from "../context/AppContext";
import { profileService } from "../services/api";

const ONBOARDING_PATH = "/client/onboarding";

/**
 * Guard cấp route cho workspace client, cùng dạng với RequireRole: đẩy sang wizard onboarding khi
 * hồ sơ của client chưa hoàn tất. Chỉ áp dụng cho role "client" — workspace PT/chủ gym/admin có
 * mối quan tâm hồ sơ riêng và không bị chặn ở đây. Miễn cho chính route onboarding để không bị
 * redirect lặp vô hạn. Khoá query gắn user.id nên đổi tài khoản không dùng lại hồ sơ của người trước.
 */
export function RequireOnboarding({ children }: { children: ReactNode }) {
  const { role, isAuthenticated, user } = useApp();
  const location = useLocation();

  const profileQuery = useQuery({
    queryKey: ["profile", user?.id],
    queryFn: () => profileService.getProfile().then((r) => r.profile),
    enabled: isAuthenticated && role === "client" && !!user?.id,
    staleTime: 60_000,
  });

  if (!isAuthenticated || role !== "client") return <>{children}</>;
  if (location.pathname.startsWith(ONBOARDING_PATH)) return <>{children}</>;

  // Tránh nháy redirect (hoặc nháy nội dung dashboard) khi lần fetch hồ sơ đầu tiên còn đang chạy —
  // không render gì thay vì đoán.
  if (profileQuery.isLoading) return null;

  // Fetch hồ sơ thất bại không phải bằng chứng onboarding chưa xong. Trong bộ E2E, lỗi này xuất hiện
  // khi gateway rate-limit: hồ sơ phía backend đã hoàn tất nhưng một query guard lỗi thoáng qua vẫn
  // đẩy người dùng vào wizard. Onboarding chỉ là cổng UX, không phải ranh giới phân quyền, nên fail
  // open (cho qua) và để chính các lời gọi API của trang báo lỗi auth/server thật nếu có.
  if (profileQuery.isError) return <>{children}</>;

  const profile = profileQuery.data;
  const needsOnboarding = !profile || profile.hasCompletedOnboarding !== true;
  if (needsOnboarding) return <Navigate to={ONBOARDING_PATH} replace />;

  return <>{children}</>;
}
