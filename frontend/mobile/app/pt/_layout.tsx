import { CalendarDays, LayoutDashboard, User, Users, Wallet } from "lucide-react-native";

import { RequireRole } from "../../src/components/guards/RequireRole";
import {
  WorkspaceTabs,
  type WorkspaceTab,
} from "../../src/components/navigation/WorkspaceTabs";

/**
 * Workspace PT. Các tab lấy từ `ptTabs` của bản thiết kế mẫu.
 *
 * Không có guard onboarding: wizard đó thu thập hồ sơ tập luyện của CLIENT, không liên quan tới không gian
 * làm việc chuyên môn của huấn luyện viên; web cũng phân định như vậy.
 *
 * PT còn có workspace client cá nhân thứ hai (xem app/client/_layout.tsx, cho phép role "pt"). Việc chuyển
 * qua lại giữa hai workspace thuộc Phase 10; phần định tuyến để làm được điều đó đã có sẵn ở đây.
 */
const ptTabs: WorkspaceTab[] = [
  { name: "dashboard", label: "Tổng quan", icon: LayoutDashboard },
  { name: "students", label: "Học viên", icon: Users },
  { name: "schedule", label: "Lịch dạy", icon: CalendarDays },
  { name: "wallet", label: "Ví", icon: Wallet },
  { name: "profile", label: "Hồ sơ", icon: User },
];

/**
 * Listing Management (M1): "Tin đăng" được mở từ hub hồ sơ giống Gói dịch vụ, là route ẩn chứ không phải tab.
 * Tách thành hằng riêng và rải vào `hiddenRoutes` bên dưới để danh sách cũ không bị đụng tới.
 */
const LISTING_HIDDEN_ROUTES = ["listing"];

export default function PtLayout() {
  return (
    <RequireRole allow={["pt"]}>
      <WorkspaceTabs
        workspace="pt"
        tabs={ptTabs}
        // Vào được nhưng không phải tab: mọi file dưới app/pt/ đều thành một Tabs.Screen, nên thứ gì không
        // liệt kê ở đây sẽ lặng lẽ mọc thêm tab thứ sáu. Contracts là màn đi sâu từ dashboard (thiết kế giới
        // hạn năm tab, xem CLAUDE.md về tránh bùng nổ số trang).
        hiddenRoutes={[...LISTING_HIDDEN_ROUTES, "contracts", "plan-review", "plan-reviews", "packages", "collaborations", "service-orders", "gym-checkin", "messages"]}
      />
    </RequireRole>
  );
}
