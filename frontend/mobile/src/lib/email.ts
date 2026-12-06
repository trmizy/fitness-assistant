/**
 * Các ô email (C1-01). Bàn phím điện thoại tự viết hoa chữ cái đầu của ô nếu không được báo tắt, nên
 * "Khach@x.com" tới server đúng như đã gõ và một lần đăng nhập chạy được trên web lại lỗi trên mobile.
 *
 * Cần cả hai nửa: gợi ý bàn phím để chữ hoa không bị gõ ra ngay từ đầu (`emailInputProps`), và `normalizeEmail`
 * áp lên mọi thứ được gửi đi (gõ tay, dán hay autofill) để khoảng trắng hoặc chữ hoa lạc vào không lọt qua form.
 *
 * Runs with: ../../node_modules/.bin/tsx --test src/lib/__tests__/email.test.ts
 */

/** Spread vào mọi `<Input>` chứa địa chỉ email. */
export const emailInputProps = {
  keyboardType: "email-address",
  autoCapitalize: "none",
  autoCorrect: false,
  autoComplete: "email",
} as const;

/** Trim và chuyển chữ thường: dạng mà mọi email rời khỏi app. Chấp nhận null/undefined. */
export function normalizeEmail(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}
