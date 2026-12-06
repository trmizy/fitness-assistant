import { prisma } from "../repositories/auth.repository";

/**
 * Hàm chỉ đọc phục vụ quy tắc "admin không được tự khoá mình / không để hệ thống hết admin".
 * Tách thành module riêng để repository/service auth dùng chung không phải sửa, và export dạng object
 * để test thay được hàm đếm.
 */
export const adminAccountGuard = {
  countActiveAdmins: (): Promise<number> =>
    prisma.user.count({ where: { role: "ADMIN", isActive: true } }),
};
