/**
 * Đơn dịch vụ 1-1: điều kiện nút hoàn tiền + lý do bắt buộc.
 * Chạy: npx tsx --test src/app/pages/client/__tests__/personalizedOrderRefund.test.ts (từ frontend/web)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { canRequestRefund, refundReasonError, REFUND_ALREADY_SENT_STATUSES } from "../personalizedOrderRefund";

describe("canRequestRefund", () => {
  it("is offered while the PT is working or has delivered", () => {
    for (const s of ["PT_REVIEWING", "IN_PROGRESS", "DRAFT_DELIVERED", "REVISION_REQUESTED", "REVISION_IN_PROGRESS", "ACCEPTED", "ACTIVE"]) {
      assert.equal(canRequestRefund(s), true, s);
    }
  });
  it("is hidden once a request/dispute is already pending or the order is over", () => {
    for (const s of ["REFUND_REQUESTED", "DISPUTED", "REFUNDED", "COMPLETED", "CANCELLED"]) assert.equal(canRequestRefund(s), false, s);
  });
  it("is hidden before the PT starts (use cancel instead)", () => {
    for (const s of ["PENDING_PAYMENT", "PURCHASED", "INTAKE_PENDING", "INTAKE_SUBMITTED"]) assert.equal(canRequestRefund(s), false, s);
  });
  it("tracks which statuses show the 'already sent' notice", () => {
    assert.deepEqual([...REFUND_ALREADY_SENT_STATUSES].sort(), ["DISPUTED", "REFUND_REQUESTED"]);
  });
});

describe("refundReasonError", () => {
  it("requires a real reason", () => {
    assert.match(refundReasonError("") ?? "", /tối thiểu/);
    assert.match(refundReasonError("   ngắn  ") ?? "", /tối thiểu/);
  });
  it("accepts a sentence, rejects an over-long one", () => {
    assert.equal(refundReasonError("PT chưa gửi kế hoạch sau 5 ngày"), null);
    assert.match(refundReasonError("x".repeat(2001)) ?? "", /tối đa/);
  });
});
