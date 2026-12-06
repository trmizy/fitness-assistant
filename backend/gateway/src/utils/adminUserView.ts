/**
 * Cách các màn tổng hợp của admin (`GET /admin/dashboard`, `GET /admin/users`) gắn nhãn một tài khoản
 * của auth-service.
 *
 * Trước đây cả hai route đều gộp mọi role không phải PT thành "Client" (nên tài khoản GYM_OWNER hiện như
 * client và rơi khỏi phần chia theo role của dashboard), và `/admin/users` gán cứng `status: "Active"` dù
 * auth-service đã trả `isActive`, nên tài khoản bị khoá vẫn hiện là đang hoạt động. Gom về một chỗ để hai route không lệch nhau nữa.
 */

export type AdminAuthRole = "ADMIN" | "CUSTOMER" | "PT" | "GYM_OWNER";

export function adminRoleLabel(role: string | null | undefined): "Admin" | "PT" | "Gym Owner" | "Client" {
  switch (role) {
    case "ADMIN":
      return "Admin";
    case "PT":
      return "PT";
    case "GYM_OWNER":
      return "Gym Owner";
    default:
      return "Client";
  }
}

/** Thiếu `isActive` (auth-service cũ) nghĩa là "chưa biết bị khoá", tức mặc định như cũ là Active. */
export function adminUserStatus(isActive: boolean | null | undefined): "Active" | "Inactive" {
  return isActive === false ? "Inactive" : "Active";
}

/**
 * Phần chia theo role của dashboard. `isTrainer` giữ quy tắc hiện có (role PT, hoặc hồ sơ user-service được
 * đánh dấu `isPT`); chủ phòng gym có phần riêng thay vì biến mất.
 */
export function adminRoleBreakdown(
  users: { id: string; role: string }[],
  isTrainer: (u: { id: string; role: string }) => boolean,
): { name: string; value: number }[] {
  return [
    { name: "Clients", value: users.filter((u) => u.role === "CUSTOMER").length },
    { name: "Trainers", value: users.filter(isTrainer).length },
    { name: "Gym owners", value: users.filter((u) => u.role === "GYM_OWNER").length },
  ];
}

// ── Nhãn hiển thị tiếng Việt. Các chuỗi tiếng Anh ở trên ("Client", "Active", ...) giữ làm mã ổn định
// mà client admin web và mobile dựa vào; các nhãn dưới đây mới là thứ admin ĐỌC.

export type AdminRoleCode = "ADMIN" | "CUSTOMER" | "PT" | "GYM_OWNER";

export function adminRoleCode(role: string | null | undefined): AdminRoleCode {
  return role === "ADMIN" || role === "PT" || role === "GYM_OWNER" ? role : "CUSTOMER";
}

export function adminRoleLabelVi(role: string | null | undefined): string {
  switch (adminRoleCode(role)) {
    case "ADMIN":
      return "Quản trị viên";
    case "PT":
      return "Huấn luyện viên";
    case "GYM_OWNER":
      return "Chủ phòng gym";
    default:
      return "Khách hàng";
  }
}

export function adminStatusCode(isActive: boolean | null | undefined): "ACTIVE" | "INACTIVE" {
  return isActive === false ? "INACTIVE" : "ACTIVE";
}

export function adminStatusLabelVi(isActive: boolean | null | undefined): string {
  return isActive === false ? "Đã khoá" : "Đang hoạt động";
}

/** "09/11/2026" (hoặc "09/11" khi bỏ năm): định dạng cố định, không phụ thuộc ICU/locale của server. */
export function adminDateVi(value: string | Date | null | undefined, withYear = true): string {
  if (value === null || value === undefined) return "";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  return withYear ? `${dd}/${mm}/${d.getFullYear()}` : `${dd}/${mm}`;
}

/** "14:05": 24 giờ, định dạng cố định. */
export function adminTimeVi(value: Date = new Date()): string {
  return `${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}`;
}

/** "T6": nhãn tháng tiếng Việt ngắn cho biểu đồ tăng trưởng người dùng. */
export function adminMonthLabelVi(date: Date): string {
  return `T${date.getMonth() + 1}`;
}

const SERVICE_LABEL_VI: Record<string, string> = {
  api: "Cổng API",
  auth: "Dịch vụ tài khoản",
  user: "Dịch vụ hồ sơ & huấn luyện",
  fitness: "Dịch vụ luyện tập",
  ai: "Dịch vụ AI",
  chat: "Dịch vụ trò chuyện",
};

/** Tên tiếng Việt của một service được giám sát theo khoá; khoá lạ thì dùng tên dự phòng được truyền vào. */
export function adminServiceLabelVi(key: string, fallback: string): string {
  return SERVICE_LABEL_VI[key] ?? fallback;
}

/**
 * Phần chia theo role của dashboard (tên tiếng Việt + mã role). Thay cho các tên tiếng Anh
 * "Clients / Trainers / Gym owners"; `isTrainer` giữ quy tắc trainer hiện có.
 */
export function adminRoleBreakdownVi(
  users: { id: string; role: string }[],
  isTrainer: (u: { id: string; role: string }) => boolean,
): { name: string; code: AdminRoleCode; value: number }[] {
  return [
    { name: "Khách hàng", code: "CUSTOMER", value: users.filter((u) => u.role === "CUSTOMER").length },
    { name: "Huấn luyện viên", code: "PT", value: users.filter(isTrainer).length },
    { name: "Chủ phòng gym", code: "GYM_OWNER", value: users.filter((u) => u.role === "GYM_OWNER").length },
  ];
}
