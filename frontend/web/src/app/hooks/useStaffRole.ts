import { useQuery } from "@tanstack/react-query";
import { gymService } from "../services/api";
import { useApp } from "../context/AppContext";
import { hasPartnerPermission, normalizePartnerRole, normalizePermissions, type PartnerPermission } from "../utils/gymStaffRole";

/** Cùng query key với Sidebar / AppShell (["partner-onboarding-status"]) nên chỉ là đọc cache, không thêm request.
 *  Chỉ chạy khi role là gym_owner. `can()` chỉ để ẩn/hiện UI theo quyền; backend mới là nơi cưỡng chế quyền thật. */
export function useStaffRole() {
  const { role: appRole } = useApp();
  const q = useQuery({
    queryKey: ["partner-onboarding-status"],
    queryFn: () => gymService.getOnboardingStatus(),
    enabled: appRole === "gym_owner",
  });
  const role = normalizePartnerRole(q.data?.role);
  const rawRole = q.data?.role;
  const rawPermissions = q.data?.permissions;
  return {
    role,
    /** permissions[] của server đúng như được gửi (chỉ chuỗi); rỗng khi đang tải / không rõ / backend cũ. */
    permissions: normalizePermissions(rawPermissions),
    /** Item 5: fail-closed — false khi role/permissions đang tải, không rõ hoặc thiếu (xem hasPartnerPermission). */
    can: (permission: PartnerPermission) => hasPartnerPermission(rawRole, rawPermissions, permission),
    isLoading: q.isLoading,
    isError: q.isError,
    error: q.error,
    refetch: q.refetch,
  };
}
