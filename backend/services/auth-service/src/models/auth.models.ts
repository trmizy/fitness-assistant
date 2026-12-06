import { z } from "zod";

// Chỉ min(8) thì vẫn nhận "password"/"12345678". Schema dưới đây là cái thực sự áp dụng khi đăng ký
// (registerStartSchema bên dưới là alias của nó). @gym-coach/shared cũng export một registerSchema trùng
// tên với cùng quy tắc, nhưng hiện không route đăng ký thật nào import nó; file này mới là cái có hiệu lực.
// loginSchema bên dưới cố ý chỉ là chuỗi không ràng buộc: siết lúc đăng nhập sẽ từ chối mật khẩu thật của
// người dùng cũ tạo trước khi có quy tắc này.
const PASSWORD_COMPLEXITY = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/;

/**
 * Chính sách mật khẩu duy nhất: >= 8 ký tự, có chữ hoa, chữ thường và chữ số.
 * Đăng ký, tự đổi mật khẩu, đặt lại bằng token và nhận thư mời đều dùng đúng định nghĩa này
 * (trước đây đặt lại/đổi/mời chỉ kiểm `length >= 8` nên "alllowercase1" lọt qua).
 */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_POLICY_MESSAGE_VI =
  "Mật khẩu phải có ít nhất 8 ký tự, gồm chữ hoa, chữ thường và chữ số";
export const passwordPolicySchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH)
  .regex(PASSWORD_COMPLEXITY, "Password must contain an uppercase letter, a lowercase letter, and a number");

/** Trả câu thông báo tiếng Việt nếu `password` vi phạm chính sách, ngược lại trả null. */
export function passwordPolicyViolation(password: unknown): string | null {
  return passwordPolicySchema.safeParse(password).success ? null : PASSWORD_POLICY_MESSAGE_VI;
}

// Email thực tế không phân biệt hoa/thường (bàn phím điện thoại tự viết hoa chữ đầu), nên mọi đường ghi/tra
// cứu mới đều trim + lowercase, giống partnerApplicationStartSchema. Trước đây đăng ký giữ nguyên chữ đã
// gõ, nên "Foo@x.com" tạo được tài khoản thứ hai bên cạnh "foo@x.com".
const normalizedEmail = z.string().trim().toLowerCase().email().max(254);

// Tên giới hạn 100 ký tự (cập nhật hồ sơ cũng giới hạn như vậy).
// Bản web cũ gửi "." làm họ cho tên một từ. Họ rỗng hoặc chỉ toàn dấu chấm coi như "không có họ" và bị bỏ ở đây,
// không lưu (nếu lưu sẽ hiện thành "Nguyễn ." khắp nơi).
const optionalLastName = z
  .string()
  .trim()
  .max(100)
  .optional()
  .transform((v) => (v === undefined || /^\.*$/.test(v) ? undefined : v));

export const registerSchema = z.object({
  email: normalizedEmail,
  password: passwordPolicySchema,
  firstName: z.string().trim().max(100).optional(),
  lastName: optionalLastName,
});

export const registerStartSchema = registerSchema;

export const registerVerifySchema = z.object({
  email: normalizedEmail,
  otp: z.string().min(6).max(6),
});

// Gửi lại mã cho đăng ký đang chờ xác minh email. Chỉ nhận email: bản ghi chờ đã giữ mật khẩu băm và tên từ
// POST /auth/register ban đầu, nên gửi lại không thể đổi tài khoản sắp được tạo.
export const registerResendSchema = z.object({
  email: normalizedEmail,
});

// Quên mật khẩu. Cố ý chỉ nhận email: không thứ gì người gọi gửi lên được ảnh hưởng tới nơi link trong email
// trỏ tới (xem authController.requestPasswordReset).
export const passwordResetRequestSchema = z.object({
  email: normalizedEmail,
});

// Đăng nhập giữ nguyên chữ hoa/thường đã gõ (chỉ trim): authRepository.findUserByEmail thử đúng cách viết đó
// trước để phân biệt được hai tài khoản cũ chỉ khác nhau ở hoa/thường; nếu không thì so không phân biệt hoa/thường.
export const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string(),
});

export const refreshSchema = z.object({
  refreshToken: z.string(),
});

export const updateMeSchema = z.object({
  firstName: z.string().trim().min(1).max(100).optional(),
  lastName: z.string().trim().min(1).max(100).optional(),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: passwordPolicySchema,
});

// Đã bỏ role GYM_STAFF, xem comment ở enum Role trong schema.prisma.
export const roleSchema = z.enum(["ADMIN", "CUSTOMER", "PT", "GYM_OWNER"]);

export const updateUserRoleSchema = z.object({
  role: roleSchema,
});

export type RegisterDto = z.infer<typeof registerSchema>;
export type RegisterStartDto = z.infer<typeof registerStartSchema>;
export type RegisterVerifyDto = z.infer<typeof registerVerifySchema>;
export type LoginDto = z.infer<typeof loginSchema>;
export type RefreshDto = z.infer<typeof refreshSchema>;
export type UpdateMeDto = z.infer<typeof updateMeSchema>;
export type ChangePasswordDto = z.infer<typeof changePasswordSchema>;
export type UpdateUserRoleDto = z.infer<typeof updateUserRoleSchema>;

/**
 * Lỗi kiểm tra dữ liệu khi đăng ký / OTP trước đây trả "Validation failed" tiếng Anh trần mà web hiển thị nguyên văn.
 * Đổi lỗi Zod thành một câu tiếng Việt + mã ổn định (`details` gốc vẫn được giữ cho client nào cần).
 */
export function describeValidationError(error: z.ZodError): { error: string; code: string } {
  const paths = error.errors.map((e) => String(e.path[0] ?? ""));
  if (paths.includes("password") || paths.includes("newPassword")) {
    return { error: PASSWORD_POLICY_MESSAGE_VI, code: "WEAK_PASSWORD" };
  }
  if (paths.includes("email")) return { error: "Email không hợp lệ", code: "INVALID_EMAIL" };
  if (paths.includes("firstName") || paths.includes("lastName")) return { error: "Họ và tên không hợp lệ (tối đa 100 ký tự)", code: "NAME_TOO_LONG" };
  if (paths.includes("otp")) return { error: "Mã xác nhận gồm 6 chữ số", code: "OTP_FORMAT_INVALID" };
  return { error: "Dữ liệu chưa hợp lệ. Vui lòng kiểm tra lại thông tin đã nhập.", code: "VALIDATION_FAILED" };
}
