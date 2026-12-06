import { Building2, ConciergeBell, LayoutDashboard, Receipt, UserRound } from "lucide-react-native";
import { useQuery } from "@tanstack/react-query";

import { RequireRole } from "../../src/components/guards/RequireRole";
import { RequirePartnerAccess } from "../../src/components/guards/RequirePartnerAccess";
import {
  WorkspaceTabs,
  type WorkspaceTab,
} from "../../src/components/navigation/WorkspaceTabs";
import { useApp } from "../../src/context/AppContext";
import { ALL_STAFF_TABS, staffTabsFor } from "../../src/features/gymOwner/staffRoles";
import { gymService } from "../../src/services/api";
import { hasPartnerPermission } from "../../src/features/gymOwner/permissions";
import { usePendingCheckinExceptionCount } from "../../src/features/gymOwner/usePendingCheckinExceptionCount";

/**
 * Workspace chủ gym. Năm tab cho chủ gym (trước là sáu khi còn "Ví"); `gymTabs` của bản thiết kế mẫu có ba tab,
 * cố ý ít hơn các vai trò khác vì việc quản lý thương hiệu/chi nhánh của vai trò này đi theo chiều sâu (một
 * chi nhánh, rồi các gói của nó, rồi tài liệu) chứ không dàn ngang.
 *
 * Bất biến một-chủ-một-thương-hiệu mà workspace này không được vi phạm: không có gì ở đây hay ở màn nào bên dưới
 * tạo hoặc chọn thương hiệu. gym-service suy ra từ quyền sở hữu và bỏ qua brandId do client gửi
 * (xem features/gymOwner/gymOwner.ts).
 *
 * Hai guard theo thứ tự: vai trò trước (có phải chủ gym không?), rồi quyền đối tác (hồ sơ đã được duyệt chưa?).
 * Guard thứ hai fail CLOSED, xem RequirePartnerAccess.
 */
const gymTabs: WorkspaceTab[] = [
  { name: "dashboard", label: "Tổng quan", icon: LayoutDashboard },
  { name: "gyms", label: "Phòng gym", icon: Building2 },
  // N15M-08 / N15M-10: mỗi vai trò hẹp có một "nhà" riêng: quầy của lễ tân và phần tài chính chỉ-đọc của kế toán.
  // "Ví" không còn là tab mà là màn đi sâu của "Tài chính" (route ẩn `wallet`, xem hiddenRoutes).
  { name: "front-desk", label: "Quầy lễ tân", icon: ConciergeBell },
  { name: "finance", label: "Tài chính", icon: Receipt },
  // Tab thứ tư, ngoài `gymTabs` ba tab của bản thiết kế: WB-18 (hồ sơ chủ gym) là màn web mọc thêm
  // sau khi Figma vẽ xong, và nó chứa mật khẩu + tài khoản nhận tiền — không thể chôn sau hai lần
  // bấm. Mọi không gian khác cũng có tab hồ sơ, nên đây là chỗ người dùng sẽ đi tìm.
  { name: "profile", label: "Hồ sơ", icon: UserRound },
];

export default function GymOwnerLayout() {
  return (
    <RequireRole allow={["gym_owner"]}>
      <RequirePartnerAccess>
        <GymTabs />
      </RequirePartnerAccess>
    </RequireRole>
  );
}

/** Listing Management (M2): "Tin đăng & tiện ích" là màn đi sâu từ Phòng gym / màn chi nhánh, không bao giờ là tab. */
const LISTING_HIDDEN_ROUTES = ["listing"];

// `wallet`: trước là tab "Ví", nay mở từ "Tài chính" (chỉ chủ gym; màn tự kiểm lại finance.wallet.view). Giữ làm route ẩn để link cũ vẫn dùng được.
const hiddenRoutes = [...LISTING_HIDDEN_ROUTES, "plans", "collaborations", "managers", "checkin-qr", "branch", "wallet"];

/**
 * Tab bar theo vai trò (staffRoles.ts, phản chiếu quyền default-deny của gym-service): chủ gym = Tổng quan / Phòng gym / Quầy lễ tân /
 * Tài chính (có Ví & rút tiền) / Hồ sơ; quản lý = Tổng quan / Phòng gym / Quầy lễ tân / Hồ sơ; lễ tân = Quầy lễ tân + Hồ sơ; kế toán =
 * Tài chính + Hồ sơ. Tab mà vai trò không dùng được thì ẩn (href null) thay vì hiện rồi bị 403; đây chỉ là ẩn giao diện,
 * backend vẫn kiểm quyền. Chưa biết vai trò thì chỉ hiện Hồ sơ (fail-closed).
 */
function GymTabs() {
  const { user } = useApp();
  const status = useQuery({
    queryKey: ["partner-onboarding-status", user?.id ?? "guest"],
    queryFn: () => gymService.getOnboardingStatus(),
  });
  const keep: string[] = staffTabsFor(status.data);
  const dropped = ALL_STAFF_TABS.filter((n) => !keep.includes(n));
  // Item 6: badge trên "Quầy lễ tân" = số yêu cầu ngoại lệ check-in đang chờ chủ gym / quản lý này duyệt (poll mỗi 30 giây).
  const canApproveExceptions = keep.includes("front-desk") && hasPartnerPermission(status.data, "checkin.exception.approve");
  const pendingExceptions = usePendingCheckinExceptionCount(canApproveExceptions);
  return (
    <WorkspaceTabs
      workspace="gym"
      tabs={gymTabs
        .filter((t) => keep.includes(t.name))
        .map((t) => (t.name === "front-desk" && pendingExceptions > 0 ? { ...t, badge: pendingExceptions } : t))}
      hiddenRoutes={[...hiddenRoutes, ...dropped]}
    />
  );
}
