/**
 * Nhãn tiếng Việt cho dịch vụ PT cá nhân hoá + intake đọc được.
 * Chạy: npx tsx --test src/app/utils/__tests__/personalizedServiceLabels.test.ts (từ frontend/web)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  intakeEntries, levelLabel, goalLabel, orderStatusLabel, serviceTypeLabel, serviceStatusLabel,
  ORDER_STATUS_VI, SERVICE_TYPE_VI,
} from "../personalizedServiceLabels";

describe("personalized service labels", () => {
  it("never leaves a raw enum visible", () => {
    assert.equal(orderStatusLabel("INTAKE_PENDING"), "Chờ điền thông tin");
    assert.equal(orderStatusLabel("PENDING_PAYMENT"), "Chờ thanh toán");
    assert.equal(orderStatusLabel("COMPLETED"), "Hoàn thành");
    assert.equal(orderStatusLabel("ACTIVE"), "Đang huấn luyện");
    assert.equal(levelLabel("BEGINNER"), "Mới bắt đầu");
    assert.equal(goalLabel("MUSCLE_GAIN"), "Tăng cơ");
    assert.equal(serviceTypeLabel("PERSONALIZED_WORKOUT"), "Kế hoạch tập cá nhân hoá");
    assert.equal(serviceStatusLabel("ARCHIVED"), "Đã ẩn");
  });
  it("covers every order status and service type the API can send", () => {
    for (const s of ["PENDING_PAYMENT","PURCHASED","INTAKE_PENDING","INTAKE_SUBMITTED","PT_REVIEWING","IN_PROGRESS","DRAFT_DELIVERED","REVISION_REQUESTED","REVISION_IN_PROGRESS","ACCEPTED","ACTIVE","COMPLETED","CANCELLED","REFUND_REQUESTED","REFUNDED","DISPUTED"]) {
      assert.ok(ORDER_STATUS_VI[s], s);
      assert.doesNotMatch(ORDER_STATUS_VI[s], /^[A-Z_]+$/);
    }
    for (const t of ["PERSONALIZED_WORKOUT","PERSONALIZED_NUTRITION","WORKOUT_AND_NUTRITION","ONLINE_COACHING"]) assert.ok(SERVICE_TYPE_VI[t], t);
  });
  it("falls back sensibly when the field is empty or unknown", () => {
    assert.equal(levelLabel(null), "Mọi trình độ");
    assert.equal(goalLabel(undefined), "Mọi mục tiêu");
    assert.equal(levelLabel("custom text"), "custom text");
  });
});

describe("intakeEntries", () => {
  it("turns raw keys into labelled Vietnamese rows", () => {
    const rows = intakeEntries({ age: 21, goal: "MUSCLE_GAIN", heightCm: 173, weight: 60, experienceLevel: "BEGINNER", trainingLocation: "GYM", daysPerWeek: 4, gender: "MALE", injuries: ["đau gối"], notes: "" });
    const by = Object.fromEntries(rows.map((r) => [r.label, r.value]));
    assert.deepEqual(by, {
      "Tuổi": "21 tuổi", "Giới tính": "Nam", "Chiều cao": "173 cm", "Cân nặng": "60 kg", "Mục tiêu": "Tăng cơ",
      "Trình độ": "Mới bắt đầu", "Số buổi mỗi tuần": "4 buổi", "Nơi tập": "Phòng gym", "Chấn thương / hạn chế": "đau gối",
    });
    assert.ok(rows.every((r) => !/^[a-z]+[A-Z]/.test(r.label)), "no camelCase key as a label");
  });
  it("is empty for missing data and keeps unknown keys", () => {
    assert.deepEqual(intakeEntries(null), []);
    assert.deepEqual(intakeEntries({ injuries: [] }), []);
    assert.deepEqual(intakeEntries({ foo: "bar" }), [{ key: "foo", label: "foo", value: "bar" }]);
  });
});
