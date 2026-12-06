import { Banknote, ClipboardCheck, Gavel, ShieldCheck } from "lucide-react-native";

import { RequireRole } from "../../src/components/guards/RequireRole";
import {
  WorkspaceTabs,
  type WorkspaceTab,
} from "../../src/components/navigation/WorkspaceTabs";

/**
 * Workspace admin, một bảng điều khiển vận hành. Các tab lấy từ `adminTabs` của bản thiết kế mẫu: mỗi tab là
 * một HÀNG ĐỢI công việc chứ không phải một phần của sản phẩm, nên "Duyệt"/"Xử lý"/"Rút tiền" nằm ở cấp
 * trên cùng thay vì gộp dưới một tab quản lý duy nhất.
 * `RequireRole` chỉ ẩn giao diện với tài khoản không phải admin; backend mới là nơi chặn quyền thật.
 */
const adminTabs: WorkspaceTab[] = [
  { name: "dashboard", label: "Tổng quan", icon: ShieldCheck },
  { name: "approvals", label: "Duyệt", icon: ClipboardCheck },
  { name: "resolve", label: "Xử lý", icon: Gavel },
  { name: "withdrawals", label: "Rút tiền", icon: Banknote },
];

export default function AdminLayout() {
  return (
    <RequireRole allow={["admin"]}>
      <WorkspaceTabs workspace="admin" tabs={adminTabs} hiddenRoutes={["applications", "users", "gyms", "pt-applications", "marketplace", "partners", "finance"]} />
    </RequireRole>
  );
}
