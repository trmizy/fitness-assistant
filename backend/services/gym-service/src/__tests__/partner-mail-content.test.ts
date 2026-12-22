/**
 * Mail hồ sơ đối tác: thư "cần cập nhật" phải nêu từng mục + lý do và có link đăng nhập; thư "đã nhận" có link;
 * thư mời nhân sự có tên phòng gym. BACKEND INTEGRATION (hàm thuần, không gửi mail, không DB).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applicantEmails } from '../services/partner-application.emails';
import { inviteSubject } from '../services/partner-invitation-mail';

const BASE = 'https://gymini.vn';

test('changesRequested lists every issue and document with its reason (Vietnamese labels, no enums) and a login link', () => {
  const mail = applicantEmails.changesRequested(
    [
      { kind: 'issue', key: 'BRAND', message: 'Tên thương hiệu trùng với đối tác khác' },
      { kind: 'document', key: 'BUSINESS_LICENSE', message: 'Ảnh bị mờ, chụp lại' },
    ],
    `${BASE}/`,
  );
  assert.equal(mail.subject, 'Gymini cần bạn cập nhật hồ sơ đối tác');
  for (const body of [mail.text, mail.html]) {
    assert.match(body, /1 nội dung và 1 giấy tờ/);
    assert.match(body, /Thương hiệu: Tên thương hiệu trùng với đối tác khác/);
    assert.match(body, /Giấy tờ — Giấy phép kinh doanh: Ảnh bị mờ, chụp lại/);
    assert.match(body, /https:\/\/gymini\.vn\/login/);
    assert.doesNotMatch(body, /BUSINESS_LICENSE|BRAND/);
  }
  assert.doesNotMatch(mail.text, /gymini\.vn\/\/login/);
});

test('changesRequested escapes admin text in the HTML part', () => {
  const mail = applicantEmails.changesRequested([{ kind: 'issue', key: 'OTHER', message: '<script>x</script>' }], BASE);
  assert.doesNotMatch(mail.html, /<script>/);
});

test('submitted / resubmitted / approved carry the login link; without a trusted base URL there is simply no link', () => {
  for (const mail of [applicantEmails.submitted(BASE), applicantEmails.resubmitted(BASE), applicantEmails.approved(BASE)]) {
    assert.match(mail.text, /https:\/\/gymini\.vn\/login/);
    assert.match(mail.html, /href="https:\/\/gymini\.vn\/login"/);
  }
  assert.doesNotMatch(applicantEmails.submitted().text, /https?:\/\//);
});

test('staff invitation subject names the venue; falls back to the old wording when the name is unknown', () => {
  assert.equal(inviteSubject('lễ tân', 'FitPro Gym'), 'Lời mời làm lễ tân tại FitPro Gym');
  assert.equal(inviteSubject('lễ tân', 'FitPro Gym', true), 'Lời mời làm lễ tân tại FitPro Gym (gửi lại)');
  assert.equal(inviteSubject('lễ tân', null), 'Lời mời làm lễ tân phòng tập');
});
