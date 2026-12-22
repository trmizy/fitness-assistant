import nodemailer from "nodemailer";
import { logger } from "@gym-coach/shared";

// Gửi email qua SMTP (nodemailer). Cấu hình lấy từ biến môi trường SMTP_*.
const SMTP_HOST = process.env.SMTP_HOST;
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const SMTP_FROM = process.env.SMTP_FROM;
// TLS ngầm định khi SMTP_SECURE=true hoặc cổng 465; các cổng khác (vd 587) dùng STARTTLS qua nodemailer
const SMTP_SECURE =
  (process.env.SMTP_SECURE || "").toLowerCase() === "true" || SMTP_PORT === 465;

// Đủ 4 biến host/user/pass/from mới coi là đã cấu hình SMTP
function assertSmtpConfig() {
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS || !SMTP_FROM) {
    return false;
  }

  return true;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Tên hiển thị đầy đủ từ họ/tên người dùng nhập lúc đăng ký (firstName = từ đầu, lastName = phần còn lại). */
export function joinDisplayName(firstName?: string | null, lastName?: string | null): string | undefined {
  const name = [firstName, lastName].map((p) => (p ?? "").trim()).filter(Boolean).join(" ");
  return name || undefined;
}

/** Nội dung mail OTP đăng ký (tiếng Việt, cùng giọng với mail đặt lại mật khẩu). Thuần hàm để test. */
export function buildOtpEmail(params: { otp: string; fullName?: string; expiresInMinutes: number }) {
  const { otp, expiresInMinutes } = params;
  const name = params.fullName?.trim();
  const greeting = name ? `Xin chào ${name},` : "Xin chào,";
  const subject = "Mã xác minh Gymini";
  const text = [
    greeting,
    "",
    "Mã xác minh email đăng ký Gymini của bạn là:",
    otp,
    "",
    `Mã có hiệu lực trong ${expiresInMinutes} phút. Vui lòng không chia sẻ mã này với bất kỳ ai.`,
    "",
    "Nếu bạn không yêu cầu, hãy bỏ qua email này.",
  ].join("\n");
  const html = `
    <div style="font-family:Arial,sans-serif;line-height:1.5;">
      <p>${escapeHtml(greeting)}</p>
      <p>Mã xác minh email đăng ký Gymini của bạn là:</p>
      <p style="font-size:20px;font-weight:bold;letter-spacing:2px;">${escapeHtml(otp)}</p>
      <p>Mã có hiệu lực trong ${expiresInMinutes} phút. Vui lòng không chia sẻ mã này với bất kỳ ai.</p>
      <p>Nếu bạn không yêu cầu, hãy bỏ qua email này.</p>
    </div>
  `;
  return { subject, text, html };
}

// Gửi OTP đăng ký. Chưa cấu hình SMTP: production thì ném lỗi 500; ngoài production thì ghi warning
// (kèm cả OTP, chỉ để dev lấy mã) và trả delivered=false để nơi gọi trả devOtp.
export async function sendOtpEmail(
  to: string,
  otp: string,
  fullName?: string,
  expiresInMinutes = 10,
) {
  const hasSmtpConfig = assertSmtpConfig();
  if (!hasSmtpConfig) {
    if (process.env.NODE_ENV === "production") {
      throw { status: 500, message: "Email service not configured" };
    }

    logger.warn(
      { to, otp },
      "SMTP not configured. Using development OTP fallback.",
    );
    return { delivered: false as const };
  }

  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    auth:
      SMTP_USER && SMTP_PASS ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
  });

  const { subject, text, html } = buildOtpEmail({ otp, fullName, expiresInMinutes });

  await transporter.sendMail({
    from: SMTP_FROM,
    to,
    subject,
    text,
    html,
  });

  logger.info({ to }, "OTP email sent");
  return { delivered: true as const };
}

/**
 * Gửi email chung, cho các service khác cần báo user bằng email mà không có SMTP riêng
 * (vd xác nhận hợp đồng sau thanh toán). Cùng cách xử lý thiếu cấu hình như sendOtpEmail: ngoài
 * production thì chỉ ghi log và bỏ qua, để không làm hỏng luồng của nơi gọi chỉ vì một thông báo.
 */
export async function sendPlainEmail(params: {
  to: string;
  subject: string;
  text: string;
  html?: string;
}) {
  const hasSmtpConfig = assertSmtpConfig();
  if (!hasSmtpConfig) {
    if (process.env.NODE_ENV === "production") {
      throw { status: 500, message: "Email service not configured" };
    }
    logger.warn(
      { to: params.to, subject: params.subject },
      "SMTP not configured. Skipping email send.",
    );
    return { delivered: false as const };
  }

  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    auth:
      SMTP_USER && SMTP_PASS ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
  });

  await transporter.sendMail({
    from: SMTP_FROM,
    to: params.to,
    subject: params.subject,
    text: params.text,
    html: params.html,
  });

  logger.info({ to: params.to, subject: params.subject }, "Email sent");
  return { delivered: true as const };
}
