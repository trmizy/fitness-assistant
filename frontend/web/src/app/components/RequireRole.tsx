import type { ReactNode } from "react";
import { Link, Navigate, useLocation } from "react-router";
import { useApp, type UserRole } from "../context/AppContext";

/**
 * Guard role cấp route. Bao cả một workspace (vd. toàn bộ cây /admin/*, gồm cả AppShell) để role
 * không khớp thì không bao giờ render sidebar/khung hay nội dung trang của workspace đó — chỉ RBAC
 * ở backend mới là ranh giới bảo mật thật (xem requireRoles trong backend proxy.routes.ts và
 * các kiểm tra role riêng của từng service); đây thuần là guard UX: ngăn Client *nhìn thấy*
 * /admin/* hoặc /pt/* khi gõ thẳng URL, bản thân nó không bảo vệ dữ liệu nào.
 *
 * `role` được suy ra đồng bộ từ đối tượng `user` đã nạp xong: AppProvider khôi phục phiên
 * (bootstrapSession) trước rồi mới render children, nên khi guard này chạy thì `user`/`isAuthenticated`
 * đã là kết quả chốt, không có trạng thái "đang tải role" riêng cần chặn — cửa sổ nháy nội dung sai
 * mà một lần fetch role bất đồng bộ thật sẽ tạo ra không tồn tại trong mô hình auth hiện tại.
 */
export function RequireRole({
  allow,
  children,
}: {
  allow: UserRole[];
  children: ReactNode;
}) {
  const { role, isAuthenticated } = useApp();
  const location = useLocation();

  // Redirect thay vì render rỗng. Trước đây hàm này `return null` với giả định AppShell (nằm trong
  // `children`) sẽ tự redirect — nhưng trả null chính là thứ khiến AppShell không bao giờ mount, nên
  // không ai redirect và người chưa đăng nhập vào /admin/* hay /pt/* chỉ đứng ở màn trắng tại URL
  // được bảo vệ. Giờ việc khôi phục phiên xong trước khi render gì (xem services/session.ts), nên
  // khi guard này chạy, `isAuthenticated: false` là câu trả lời đã chốt chứ không phải đang tải.
  //
  // Guard này nằm NGOÀI AppShell (bao nó), nên khi nó kích hoạt thì effect isAuthenticated của
  // AppShell không có cơ hội chạy — đoạn lưu đường dẫn quay lại của AppShell (xem AppShell.tsx)
  // là code chết trong trường hợp này. Mang theo cùng `state.from` ở đây, nếu không thì phiên
  // rớt giữa chừng (vd. ngay sau khi redirect thanh toán về /client/payments/result mà token đã hết
  // hạn) sẽ bỏ người dùng ở trang login mà không có đường quay lại thứ họ đang xem.
  if (!isAuthenticated) {
    return <Navigate to="/login" state={{ from: location.pathname + location.search }} replace />;
  }

  if (!allow.includes(role)) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6 bg-zinc-950">
        <div
          data-testid="role-forbidden-card"
          className="max-w-md w-full rounded-2xl border border-zinc-800/60 bg-zinc-900 p-6 text-center"
        >
          <h2 className="text-zinc-100 text-lg font-bold mb-2">
            403 — Không có quyền truy cập
          </h2>
          <p className="text-zinc-400 text-sm">
            Tài khoản của bạn không có quyền xem trang này.
          </p>
          {/* N13J-07: "/" là RootRedirect, đưa mỗi role (kể cả chủ gym đang ở trạng thái ứng viên) về trang chủ riêng của họ. */}
          <Link
            to="/"
            replace
            data-testid="role-forbidden-home"
            className="mt-5 inline-flex min-h-11 items-center justify-center rounded-lg bg-green-500 px-5 py-2.5 text-sm font-bold text-black transition-all hover:bg-green-400"
          >
            Về trang chính
          </Link>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
