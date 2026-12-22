/**
 * Mail OTP đăng ký phải hoàn toàn bằng tiếng Việt, gọi bằng tên đầy đủ, không lặp đoạn. BACKEND INTEGRATION (hàm thuần, không gửi mail thật).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildOtpEmail, joinDisplayName } from "../services/email.service";

test("OTP mail is Vietnamese, greets the full name and states the code and expiry once", () => {
  const { subject, text, html } = buildOtpEmail({ otp: "123456", fullName: "Nguyễn Văn An", expiresInMinutes: 10 });
  assert.equal(subject, "Mã xác minh Gymini");
  assert.match(text, /^Xin chào Nguyễn Văn An,/);
  assert.match(html, /Xin chào Nguyễn Văn An,/);
  for (const body of [text, html]) {
    assert.doesNotMatch(body, /Your verification|expires in|Hi |ignore this/i);
    assert.equal(body.split("123456").length - 1, 1, "code appears exactly once");
    assert.equal(body.split("10 phút").length - 1, 1, "expiry stated exactly once");
  }
});

test("OTP mail without a name greets generically and escapes HTML in the name", () => {
  assert.match(buildOtpEmail({ otp: "000111", expiresInMinutes: 10 }).text, /^Xin chào,/);
  const { html } = buildOtpEmail({ otp: "000111", fullName: "<b>x</b>", expiresInMinutes: 10 });
  assert.doesNotMatch(html, /<b>x<\/b>/);
});

test("joinDisplayName joins first + last, trims, and returns undefined when both are empty", () => {
  assert.equal(joinDisplayName("TEST", "User"), "TEST User");
  assert.equal(joinDisplayName("An", null), "An");
  assert.equal(joinDisplayName(" ", undefined), undefined);
});
