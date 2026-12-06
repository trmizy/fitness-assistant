import { View } from "react-native";
import {
  Dumbbell,
  HandHeart,
  Home,
  MessageCircle,
  User,
} from "lucide-react-native";

import { RequireRole } from "../../src/components/guards/RequireRole";
import { RequireOnboarding } from "../../src/components/guards/RequireOnboarding";
import {
  WorkspaceTabs,
  type WorkspaceTab,
} from "../../src/components/navigation/WorkspaceTabs";
import { AiCoachFab } from "../../src/features/coach/AiCoachFab";
import { ResumePendingCheckout } from "../../src/features/payments/ResumePendingCheckout";

/**
 * Workspace client, nhóm người dùng lớn nhất của app.
 *
 * Năm tab này theo doc 08 §4.2, được chốt ngày 2026-09-13 khi bản thiết kế mẫu lệch so với brief: bản mẫu giữ
 * **Dinh dưỡng** làm tab và đẩy AI Coach ra nút nổi, còn brief yêu cầu **Trò chuyện** là tab và gộp dinh dưỡng
 * vào điều hướng con của một tab lớn hơn. Brief thắng, nên dinh dưỡng nằm trong Tập luyện (Phase 6).
 *
 * AI Coach (WB-12): ngày 2026-09-22 chốt theo hướng đảo lại của web về sau, AI Coach là nút nổi của thiết kế
 * (phủ trên gốc năm tab) mở `client/ai-coach`, còn "Trò chuyện" chỉ chứa các hội thoại giữa người với người.
 *
 * Cả hai guard nằm ngoài các tab để cả tab bar lẫn màn nào cũng không render cho sai tài khoản: vai trò
 * trước (có phải client không?), rồi tới onboarding (client đã thiết lập xong chưa?).
 * `ResumePendingCheckout` mở lại giao dịch cổng thanh toán đang dở của tài khoản này.
 */
const clientTabs: WorkspaceTab[] = [
  { name: "dashboard", label: "Trang chủ", icon: Home },
  { name: "workout", label: "Tập luyện", icon: Dumbbell },
  { name: "services", label: "Dịch vụ", icon: HandHeart },
  { name: "messages", label: "Trò chuyện", icon: MessageCircle },
  { name: "profile", label: "Cá nhân", icon: User },
];

export default function ClientLayout() {
  return (
    <RequireRole allow={["client", "pt"]}>
      <RequireOnboarding>
        <View className="flex-1">
          <WorkspaceTabs
            workspace="client"
            tabs={clientTabs}
            // Vào được nhưng không phải tab: onboarding (RequireOnboarding redirect tới đây) và các màn
            // mà năm tab đẩy tới; mọi file dưới app/client/ đều thành một Tabs.Screen, nên thứ gì không
            // liệt kê ở đây sẽ lặng lẽ mọc thêm tab thứ sáu.
            hiddenRoutes={[
              "onboarding",
              "notifications",
              "inbody",
              "stats",
              "library",
              "plans",
              "roadmap",
              "ai-coach",
              "payments",
            ]}
            fullScreenRoutes={["onboarding", "ai-coach"]}
          />
          <AiCoachFab />
          <ResumePendingCheckout />
        </View>
      </RequireOnboarding>
    </RequireRole>
  );
}
