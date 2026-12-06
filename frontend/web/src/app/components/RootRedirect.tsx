import { lazy } from "react";
import { Navigate } from "react-router";
import { useApp } from "../context/AppContext";
import { ROLE_HOME } from "../config/landing";
import { useGymOwnerAccessState } from "../hooks/useGymOwnerAccessState";
import { APPLICANT_STATES } from "../services/partnerApplication";

// Trang chủ website công khai cho khách. Lazy: người đã đăng nhập không bao giờ tải nó (Root đã có sẵn <Suspense>).
const PublicHomeEntry = lazy(() => import("../pages/public-site/PublicHomeEntry").then((m) => ({ default: m.PublicHomeEntry })));

/**
 * Quyết định "/" hiển thị gì, tuỳ phiên đăng nhập có còn hay không.
 *
 * - Đã đăng nhập: đi thẳng tới trang chủ của role (ứng viên chủ gym: tới hồ sơ đăng ký). Giữ nguyên như cũ và quan
 *   trọng vì app có thể khởi động ở "/" với phiên đã lưu hoàn toàn hợp lệ — đẩy họ tới form login làm họ phải gõ lại
 *   mật khẩu ("mỗi lần đóng app là bị đăng xuất").
 * - Khách: trang chủ website công khai (URL chuẩn "/"; /gioi-thieu cũ redirect về đây). Trước đây là
 *   `<Navigate to="/login" replace />` cứng; nút "Đăng nhập" / "Bắt đầu" ở header của site dẫn tiếp tới /login và /register.
 *
 * Đọc `isAuthenticated` đồng bộ ở đây là an toàn: việc khôi phục phiên xong trước khi router render gì
 * (AppProvider giữ splash đến lúc đó), nên đó là câu trả lời đã chốt chứ không phải đang tải.
 */
export function RootRedirect() {
  const { isAuthenticated, role } = useApp();
  // Chủ phòng gym: đích phụ thuộc trạng thái hồ sơ (ứng viên chưa duyệt không có dashboard vận hành).
  // Hook này chỉ bật query khi role là gym_owner nên không thêm request cho role khác.
  const access = useGymOwnerAccessState();
  if (isAuthenticated && role === "gym_owner") {
    if (access.isLoading) return null;
    if (access.data && APPLICANT_STATES.includes(access.data.accessState)) {
      return <Navigate to="/partner/application" replace />;
    }
  }
  if (!isAuthenticated) return <PublicHomeEntry />;
  return <Navigate to={ROLE_HOME[role]} replace />;
}
