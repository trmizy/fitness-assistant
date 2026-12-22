/**
 * Vòng sửa mobile sau đợt kiểm máy thật 22/12/2026: các hàm thuần mới.
 *
 * Chạy: npx tsx --test src/features/__tests__/review20261222.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { friendlyCoachError, isTechnicalErrorText } from "../coach/coach";
import { heroDateLabel, weekPlanProgress } from "../dashboard/dashboardWeek";
import { chatLockedNote } from "../pt/pt";
import { uniqueById } from "../library/uniqueById";
import { formatInt, formatKcalText } from "../../utils/number";
import { buildEntryPayload, EMPTY_FORM } from "../inbody/inbodyMath";
import { experienceStat } from "../coach/ptCardModel";
import { complaintIssueLabel, normalizeComplaints } from "../services/complaints";
import { gymMembershipsRoute, notificationRoute } from "../notifications/notifications";

describe("AI Coach: lỗi kỹ thuật không lộ ra màn hình", () => {
  it("một dump zod/JSON được thay bằng câu tiếng Việt", () => {
    const dump = '[{"code":"invalid_type","expected":"string","path":["answer"],"message":"Required"}]';
    assert.equal(isTechnicalErrorText(dump), true);
    assert.match(friendlyCoachError(dump), /AI Coach chưa trả lời được/);
  });
  it("câu tiếng Việt do server viết được giữ, Connection lost thành câu riêng", () => {
    assert.equal(friendlyCoachError("Đề xuất đã hết hạn"), "Đề xuất đã hết hạn");
    assert.match(friendlyCoachError("Connection lost"), /Kết nối bị gián đoạn/);
    assert.equal(friendlyCoachError("", "X"), "X");
  });
});

describe("Trang chủ: tiến độ tuần và nhãn ngày", () => {
  const monday = new Date(2026, 11, 21);
  it("đếm buổi trong tuần, bỏ buổi huỷ, và đếm buổi đã xong", () => {
    const rows = [
      { date: "2026-12-21", status: "COMPLETED" },
      { date: "2026-12-23", status: "SCHEDULED" },
      { date: "2026-12-27", status: "SCHEDULED" },
      { date: "2026-12-24", status: "CANCELLED" },
      { date: "2026-12-28", status: "SCHEDULED" },
    ];
    assert.deepEqual(weekPlanProgress(rows, monday), { planned: 3, done: 1 });
    assert.deepEqual(weekPlanProgress(undefined, monday), { planned: 0, done: 0 });
  });
  it("hero nói rõ hôm nay hay ngày mai", () => {
    const now = new Date(2026, 11, 22, 10);
    assert.equal(heroDateLabel("2026-12-22", "T.3, 22/12", now), "Hôm nay");
    assert.equal(heroDateLabel("2026-12-23", "T.4, 23/12", now), "Ngày mai · T.4, 23/12");
    assert.equal(heroDateLabel("2026-12-25", "T.6, 25/12", now), "T.6, 25/12");
  });
});

describe("PT: nhắn tin trước khi học viên trả", () => {
  it("hợp đồng chưa trả giải thích vì sao chưa nhắn được", () => {
    assert.match(chatLockedNote("PENDING_PAYMENT") ?? "", /sau khi học viên thanh toán/);
    assert.equal(chatLockedNote("ACTIVE"), null);
    assert.equal(chatLockedNote(null), null);
  });
});

describe("Thư viện bài tập và số liệu", () => {
  it("uniqueById giữ bản đầu, không đụng dòng không có id", () => {
    assert.deepEqual(uniqueById([{ id: "a", n: 1 }, { id: "a", n: 2 }, { id: "b", n: 3 }]).map((r) => r.n), [1, 3]);
    assert.equal(uniqueById([{ n: 1 }, { n: 2 }] as unknown as { id?: string }[]).length, 2);
  });
  it("số nguyên theo kiểu Việt Nam", () => {
    assert.equal(formatInt(2200), "2.200");
    assert.equal(formatInt(null), "—");
    assert.equal(formatKcalText(1876.4), "1.876 kcal");
  });
  it("kinh nghiệm dạng khoảng không bị tách số", () => {
    assert.equal(experienceStat("5-10")?.value, "5–10 năm");
    assert.equal(experienceStat("5-10")?.roll, false);
  });
});

describe("InBody: nguồn dữ liệu", () => {
  it("phiếu đọc từ ảnh lưu status extracted, nhập tay thì không đặt status", () => {
    const form = { ...EMPTY_FORM, weight: "70", muscleMass: "30", bodyFatPct: "20" };
    assert.equal(buildEntryPayload(form, { fromScan: true }).status, "extracted");
    assert.equal("status" in buildEntryPayload(form), false);
  });
});

describe("Báo cáo vấn đề gym (GYM_COMPLAINT_RESOLVED)", () => {
  const ID = "c0ffee12-3456-7890-abcd-ef1234567890";
  it("link của server mở tab Hội viên với đúng báo cáo", () => {
    assert.equal(gymMembershipsRoute(`/client/gym-memberships?report=${ID}`), `/client/services?tab=memberships&reportId=${ID}`);
    assert.equal(notificationRoute({ link: `/client/gym-memberships?report=${ID}`, entityType: "GYM_COMPLAINT", entityId: ID }), `/client/services?tab=memberships&reportId=${ID}`);
  });
  it("thiếu query thì lấy entityId của báo cáo, không có gì thì mở tab Hội viên", () => {
    assert.equal(gymMembershipsRoute("/client/gym-memberships", "GYM_COMPLAINT", ID), `/client/services?tab=memberships&reportId=${ID}`);
    assert.equal(gymMembershipsRoute("/client/gym-memberships/", "GYM_COMPLAINT", null), "/client/services?tab=memberships");
  });
  it("id không an toàn bị bỏ, link khác không bị bắt nhầm", () => {
    assert.equal(gymMembershipsRoute("/client/gym-memberships?report=../x%00"), "/client/services?tab=memberships");
    assert.equal(gymMembershipsRoute("/client/services"), null);
  });
  it("danh sách báo cáo: bỏ dòng hỏng, mới nhất lên đầu, nhãn loại vấn đề", () => {
    const list = normalizeComplaints([
      { id: "1", createdAt: "2026-12-01T00:00:00Z" },
      null,
      { id: "2", createdAt: "2026-12-10T00:00:00Z" },
      { createdAt: "2026-12-11T00:00:00Z" },
    ]);
    assert.deepEqual(list.map((c) => c.id), ["2", "1"]);
    assert.deepEqual(normalizeComplaints({}), []);
    assert.equal(complaintIssueLabel("BILLING"), "Tính phí sai");
    assert.equal(complaintIssueLabel("???"), "Khác");
  });
});
